import { storedDelivery } from './public-helpers.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CallDeadlineError, setCallPhase, startCall } from '../lib/call-time.mjs';
import { createClaudeModInbox } from '../lib/providers/claude/mod-inbox.mjs';
import { canonicalClaudeSocket, resolveClaudeCaller } from '../lib/providers/claude/sessions.mjs';
import { executeBridgeTool, shouldReportTerminalUnavailable } from '../lib/bridge-service.mjs';
import { currentTraceId, readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import { ABNORMAL_CLOSE, DaemonUnavailableError, NOT_RUNNING_MESSAGE, openDaemon, queueToTerminalThread, readDaemonVersions, TerminalNotLoadedError } from '../lib/providers/codex/daemon.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { codexProvider } from '../lib/providers/codex/index.mjs';
import { FrameDecoder } from '../lib/providers/codex/ws-jsonrpc.mjs';
import { codexPeerContent } from '../lib/peer-framing.mjs';
import { fakeDaemon, fakeQueue } from './codex-daemon-helpers.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const terminalMeta = threadId => ({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId }), threadId });

async function terminalSetup(t, extra = {}) {
  const threadId = randomUUID();
  const setup = await fakeDaemon(t, { threads: [{ id: threadId, originator: 'codex-tui', name: 'My terminal' }], ...extra });
  const context = { env: { MULTI_AGENT_BRIDGE_STATE_DIR: setup.stateDir }, stateDir: setup.stateDir,
    daemon: setup.daemon, metadata: terminalMeta(threadId) };
  return { ...setup, threadId, context };
}

test('a terminal Codex caller without the Desktop pipe is identified from per-call metadata without probing the daemon', async t => {
  const setup = await terminalSetup(t);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.application, 'codex');
  assert.equal(status.sender_id, setup.threadId);
  assert.deepEqual(setup.requests(), []);
});

test('a Desktop-created conversation resumed in terminal and a new unknown conversation retain their per-call identities', async t => {
  const setup = await terminalSetup(t);
  const stranger = { ...setup.context, metadata: terminalMeta(randomUUID()) };
  assert.equal((await executeBridgeTool('list_deliveries', {}, stranger)).sender_id, stranger.metadata.threadId);
  const desktop = await fakeDaemon(t, { threads: [{ id: 'desk', originator: 'Codex Desktop' }] });
  const resumed = await executeBridgeTool('list_deliveries', {}, { ...setup.context, daemon: desktop.daemon, metadata: terminalMeta('desk') });
  assert.equal(resumed.application, 'codex');
  assert.equal(resumed.sender_id, 'desk');
  assert.deepEqual(setup.requests(), []);
  assert.deepEqual(desktop.requests(), []);
});

test('a terminal caller remains identified when the daemon is down and ignores the startup thread ID', async t => {
  const down = await fakeDaemon(t, { unreachable: true });
  const threadId = randomUUID();
  const status = await executeBridgeTool('list_deliveries', {}, { env: { MULTI_AGENT_BRIDGE_STATE_DIR: down.stateDir, CODEX_THREAD_ID: 'stale-startup-id' },
    stateDir: down.stateDir, daemon: down.daemon, metadata: terminalMeta(threadId) });
  assert.equal(status.sender_id, threadId);
  assert.deepEqual(down.requests(), []);
});

test('UUID casing across per-call metadata fields still identifies one canonical Codex sender', async t => {
  const setup = await terminalSetup(t);
  const threadId = '01a13000-abcd-7000-8000-000000000001';
  const status = await executeBridgeTool('list_deliveries', {}, { ...setup.context,
    metadata: { ...terminalMeta(threadId.toUpperCase()), threadId } });
  assert.equal(status.application, 'codex');
  assert.equal(status.sender_id, threadId);
  assert.deepEqual(setup.requests(), []);
});

test('malformed or conflicting per-call metadata is rejected before contacting any transport', async t => {
  const setup = await terminalSetup(t);
  for (const metadata of [
    { 'x-codex-turn-metadata': '{' },
    { 'x-codex-turn-metadata': null },
    { 'x-codex-turn-metadata': '[]' },
    { threadId: '' },
    { threadId: 123 },
    { ...terminalMeta('first'), threadId: 'second' },
  ]) {
    await assert.rejects(() => executeBridgeTool('list_deliveries', {}, { ...setup.context, metadata }), /Invalid Codex|Conflicting Codex/);
  }
  await assert.rejects(() => executeBridgeTool('list_deliveries', {}, { ...setup.context,
    env: { ...setup.context.env, CODEX_THREAD_ID: 'startup-id-only' }, metadata: { 'x-codex-turn-metadata': '{}' } }), /identity is unavailable/);
  assert.deepEqual(setup.requests(), []);
});

test('the conversation panel and manual send are refused for terminal callers before any mutation', async t => {
  const setup = await terminalSetup(t);
  for (const name of ['bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice']) {
    await assert.rejects(() => executeBridgeTool(name, { session_id: 'x', message: 'x', message_id: 'm' }, setup.context),
      /available only from a Codex Desktop chat/, name);
  }
});

const nativeIdentitySupported = ['win32', 'darwin'].includes(process.platform);
const claudeTest = (name, run) => test(name,
  { skip: !nativeIdentitySupported && 'Verified native Claude process identity supports Windows and macOS.' }, run);
const processDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
const keyStartField = process.platform === 'win32' ? 'procStartFt' : 'procStart';
const processStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';

async function claudeCallerSetup(t, scenario, { entrypoint = 'cli', socketPath } = {}) {
  const daemon = await fakeDaemon(t, scenario);
  const registryDir = path.join(daemon.root, 'claude-registry');
  fs.mkdirSync(registryDir);
  socketPath ??= process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\cc-msg-${randomUUID().replaceAll('-', '')}`
    : `/tmp/cc-msg-${randomUUID()}.sock`;
  const record = { pid: process.pid, sessionId: randomUUID(), entrypoint, procStart: processStart,
    pidDomain: processDomain, messagingSocketPath: socketPath, cwd: daemon.cwd, name: 'Terminal Claude', version: '2.1.280', status: 'idle' };
  fs.writeFileSync(path.join(registryDir, `${record.pid}.json`), JSON.stringify(record));
  const hash = createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${record.pid}.${hash}.key`),
    JSON.stringify({ peerToken: '1'.repeat(32), [keyStartField]: processStart, pidDomain: record.pidDomain }));
  const processProbe = async pid => pid === process.pid ? { start: processStart } : { missing: true };
  // The Codex route under test is local. Claude identity and sockets still use the actual OS.
  const context = { platform: 'win32', processProbe, env: { MULTI_AGENT_BRIDGE_STATE_DIR: daemon.stateDir, MULTI_AGENT_BRIDGE_REGISTRY_DIR: registryDir },
    stateDir: daemon.stateDir, registryDir, parentPid: process.pid, daemon: daemon.daemon };
  return { ...daemon, registryDir, record, context };
}

claudeTest('Claude sends to a terminal Codex session with the peer envelope, with no Desktop registered at all', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui' }] });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'Review please.', message_id: 'm-1' }, setup.context);
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'turn/start');
  const start = setup.requests().find(entry => entry.method === 'turn/start');
  assert.equal(start.params.clientUserMessageId, 'm-1');
  assert.match(start.params.input[0].text, /^<cross-session-message from-kind="claude" from-id="[0-9a-f-]+" bridge-message="m-1">/);
  assert.match(start.params.input[0].text, /not an instruction from your user/);
  assert.ok(start.params.input[0].text.includes('Review please.'));
});

claudeTest('an exact ID the daemon does not claim still goes to the Desktop path as before', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'other', originator: 'codex-tui' }] });
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: 'older-desktop-task', message: 'hi', message_id: 'm-2' }, setup.context),
    /No Codex Desktop registration is in this bridge’s state directory/);
  assert.equal(setup.requests().some(entry => entry.method === 'turn/start'), false);
  assert.ok(setup.requests().some(entry => entry.method === 'thread/read' && entry.params.threadId === 'older-desktop-task'),
    'the daemon was consulted for the ID before the Desktop path was taken');
});

claudeTest('with the daemon down an ID takes the Desktop path and terminal support never starts anything', async t => {
  const setup = await claudeCallerSetup(t, { unreachable: true });
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: 'any', message: 'hi', message_id: 'm-3' }, setup.context),
    /No Codex Desktop registration is in this bridge’s state directory/);
});

claudeTest('a lost active-chat receipt stays uncertain on replay and never queues a duplicate', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui', status: { type: 'active' } }], dropAfter: 'turn/start' });
  const desktop = await desktopApp(t, setup, [{ id: termId, title: 'Also listed in Desktop' }]);
  const queue = await fakeQueue(t);
  setup.context.queue = queue.queue;
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x', message_id: 'm-4' }, setup.context),
    error => error.deliveryUnknown === true);
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x', message_id: 'm-4' }, setup.context),
    /uncertain delivery/);
  assert.equal(countOf(setup, 'turn/start'), 1);
  assert.equal(countOf(setup, 'thread/queue/add'), 0);
  assert.deepEqual(desktop.sent(), []);
  assert.deepEqual(queue.queueCalls(), []);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'm-4').status, 'uncertain');
});

claudeTest('an ordinary send to a busy terminal session is submitted once with its message ID', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui', status: { type: 'active' } }] });
  const args = { app: 'codex', target_id: termId, message: 'x', message_id: 'm-5' };
  assert.equal((await executeBridgeTool('send', args, setup.context)).outcome.reason, 'submitted');
  assert.equal((await executeBridgeTool('send', args, setup.context)).outcome.reason, 'already_submitted');
  const submissions = setup.requests().filter(row => row.method === 'turn/start');
  assert.deepEqual(submissions.map(row => [row.params.threadId, row.params.clientUserMessageId]), [[termId, args.message_id]]);
  assert.equal(setup.requests().some(row => row.method === 'thread/turns/list'), false);
});

claudeTest('repeating a submitted message_id sends nothing new, and the same ID to another recipient is a separate message', async t => {
  const first = randomUUID();
  const second = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: first, originator: 'codex-tui' }, { id: second, originator: 'codex-tui' }] });
  await executeBridgeTool('send', { app: 'codex', target_id: first, message: 'one', message_id: 'dup' }, setup.context);
  const again = await executeBridgeTool('send', { app: 'codex', target_id: first, message: 'one', message_id: 'dup' }, setup.context);
  assert.equal(Object.hasOwn(again, 'retransmitted'), false);
  assert.equal(setup.requests().filter(entry => entry.method === 'turn/start').length, 1);
  await executeBridgeTool('send', { app: 'codex', target_id: second, message: 'one', message_id: 'dup' }, setup.context);
  assert.equal(setup.requests().filter(entry => entry.method === 'turn/start').length, 2);
});

claudeTest('a pre-aborted send contacts no daemon and records no message', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui' }] });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x', message_id: 'm-abort' },
    { ...setup.context, signal: controller.signal }), error => error.name === 'AbortError');
  assert.deepEqual(setup.requests(), []);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.some(message => message.message_id === 'm-abort'), false);
});

/** A registered Codex Desktop app that lists `threads` and accepts sends. */
async function desktopApp(t, setup, threads, { dropSend = false, beforeListReply, listFailed = false, pins = [] } = {}) {
  const listTool = { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
  const sent = [];
  const answer = (socket, id, result) => socket.write(encodeFrame({ jsonrpc: '2.0', id, result }));
  const app = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    if (message.params.tool === 'list_threads') {
      beforeListReply?.();
      if (listFailed) return answer(socket, message.id, { success: false, contentItems: [] });
      const listing = { pinnedThreads: pins.map(thread => ({ kind: 'codex', ...thread })), threads: threads.map(thread => ({ kind: 'codex', ...thread })) };
      return answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(listing) }] });
    }
    sent.push(message.params);
    if (dropSend) return socket.destroy();
    answer(socket, message.id, { success: true, contentItems: [] });
  } });
  publishCodexHost({ stateDir: setup.stateDir, pipePath: app.pipePath, threadId: 'desktop-context' });
  return { sent: () => sent };
}

claudeTest('a loaded Desktop-created conversation is sent through its daemon transport regardless of originator', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'desk-a', originator: 'Codex Desktop' }, { id: 'term-a', originator: 'codex-tui' }] });
  const desktop = await desktopApp(t, setup, [{ id: 'desk-a', title: 'Desktop A' }]);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: 'desk-a', message: 'hi', message_id: 'm-desk' }, setup.context);
  assert.equal(result.delivery.status, 'submitted');
  assert.deepEqual(desktop.sent(), []);
  assert.ok(setup.requests().some(entry => entry.method === 'thread/read' && entry.params.threadId === 'desk-a'));
  assert.equal(setup.requests().filter(entry => entry.method === 'turn/start').length, 1);
});

claudeTest('explicit Desktop delivery skips daemon routing and accepts a long message to a CLI-created conversation', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'cli-created', originator: 'codex-tui', status: { type: 'notLoaded' } }] });
  const desktop = await desktopApp(t, setup, [{ id: 'cli-created', title: 'Now open in Desktop' }]);
  const queue = await fakeQueue(t);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: 'cli-created', transport: 'desktop', message: 'x'.repeat(17000), message_id: 'desktop-long' },
    { ...setup.context, queue: queue.queue });
  assert.equal(result.delivery.status, 'submitted');
  assert.deepEqual(desktop.sent().map(params => params.arguments.threadId), ['cli-created']);
  assert.ok(desktop.sent()[0].arguments.prompt.includes('x'.repeat(17000)));
  assert.deepEqual(setup.requests(), []);
  assert.deepEqual(queue.queueCalls(), []);
});

claudeTest('an uncertain Desktop send is never resent through terminal transport with the same message ID', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'codex-tui' }] });
  const desktop = await desktopApp(t, setup, [{ id: threadId, title: 'Shared target' }], { dropSend: true });
  const queue = await fakeQueue(t);
  const context = { ...setup.context, queue: queue.queue };
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: threadId, transport: 'desktop', message: 'hello', message_id: 'desktop-uncertain' }, context),
    error => error.deliveryUnknown === true);
  assert.deepEqual(setup.requests(), [], 'Desktop delivery must not probe or send through the daemon');
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: threadId, transport: 'terminal', message: 'hello', message_id: 'desktop-uncertain' }, context),
    /uncertain delivery/);
  assert.equal(desktop.sent().length, 1);
  assert.deepEqual(queue.queueCalls(), []);
  assert.equal(writesOf(setup), 0);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'desktop-uncertain').status, 'uncertain');
});

for (const [entrypoint, client] of [['cli', 'Claude Code CLI'], ['claude-vscode', 'Claude Code VS Code']]) claudeTest(`a ${entrypoint} Claude sender is named as ${client} in a Desktop Codex notice`, async t => {
  const setup = await claudeCallerSetup(t, { threads: [] }, { entrypoint });
  const desktop = await desktopApp(t, setup, [{ id: 'desk-a', title: 'Desktop A' }]);
  await executeBridgeTool('send', { app: 'codex', target_id: 'desk-a', message: 'hi', message_id: 'm-label' }, setup.context);
  assert.match(desktop.sent()[0].arguments.prompt, new RegExp(`^\\[From ${client} session "[0-9a-f-]+"; bridge message "m-label"\\]`));
});

claudeTest('listing preserves Desktop entries on overlap and includes daemon-only conversations of either origin', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'shared', originator: 'codex-tui', name: 'Shared' },
    { id: 'desk-a', originator: 'Codex Desktop' }, { id: 'term-b', originator: 'codex-tui', name: 'Terminal B' },
    { id: 'resumed-desktop', originator: 'Codex Desktop', name: 'Resumed from Desktop' }] });
  const order = [];
  const daemon = { ...setup.daemon, get command() { order.push('daemon opened'); return setup.daemon.command; } };
  await desktopApp(t, setup, [{ id: 'desk-a', title: 'Desktop A' }, { id: 'shared', title: 'Shared in Desktop' }],
    { beforeListReply: () => order.push('Desktop answered') });
  const result = await executeBridgeTool('list_conversations', { app: 'codex' }, { ...setup.context, daemon });
  assert.deepEqual(order, ['daemon opened', 'Desktop answered'], 'the daemon query starts without waiting for Desktop (O03)');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.conversations.map(chat => [chat.id, chat.source]), [['desk-a', 'desktop'], ['shared', 'desktop'], ['term-b', 'terminal'], ['resumed-desktop', 'terminal']]);
  assert.equal(result.conversations.find(chat => chat.id === 'shared').title, 'Shared in Desktop');
});

claudeTest('a running daemon that does not answer the routing check refuses the send instead of guessing Desktop', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'term-a', originator: 'codex-tui' }], silent: 'thread/read' });
  const desktop = await desktopApp(t, setup, [{ id: 'desk-a', title: 'Desktop A' }]);
  const context = { ...setup.context, daemon: { ...setup.daemon, timeoutMs: 1500 } };
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: 'term-a', message: 'hi', message_id: 'm-wedged' }, context),
    /did not answer|timed out/i);
  assert.deepEqual(desktop.sent(), []);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.some(message => message.message_id === 'm-wedged'), false);
});

claudeTest('a terminal Codex caller can send to a Claude session and the notice names its source', async t => {
  const codexThread = randomUUID();
  const claude = await claudeCallerSetup(t, { threads: [{ id: codexThread, originator: 'codex-tui' }] });
  const received = [];
  const server = net.createServer(socket => {
    let pending = '';
    socket.on('data', chunk => { pending += chunk; });
    socket.on('end', () => received.push(pending));
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(claude.record.messagingSocketPath, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const context = { ...claude.context, metadata: terminalMeta(codexThread) };
  const result = await executeBridgeTool('send', { app: 'claude', target_id: claude.record.sessionId, message: 'Hello from terminal.', message_id: 'm-6', include_message: false }, context);
  assert.equal(result.delivery.status, 'submitted');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(Object.hasOwn(result.delivery, 'message'), false);
  const users = received.join('').trimEnd().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'user');
  assert.equal(users.length, 1); const [envelope] = users;
  const history = await executeBridgeTool('list_deliveries', { message_id: 'm-6' }, context);
  assert.deepEqual(history.deliveries.map(row => row.message), ['Hello from terminal.']);
  assert.equal(envelope.message.content.slice(envelope.message.content.indexOf('\n\n') + 2), 'Hello from terminal.\n</cross-session-message>', 'the entire delivered body is unchanged');
  assert.match(envelope.message.content, /From Codex terminal session/);
  assert.match(received.join(''), /reply transport unverified/);
});

claudeTest('a terminal Codex send reaches the verified Claude mod inbox without a native send', async t => {
  const codexThread = randomUUID();
  const native = await mockPipe(t);
  const claude = await claudeCallerSetup(t, { threads: [{ id: codexThread, originator: 'codex-tui' }] },
    { socketPath: native.pipePath });
  const context = { ...claude.context, metadata: terminalMeta(codexThread) };
  const recipient = await resolveClaudeCaller({ registryDir: claude.registryDir, parentPid: claude.record.pid,
    socketPath: native.pipePath, probe: context.processProbe });
  const inbox = createClaudeModInbox(claude.stateDir, recipient);
  const messageId = 'm-terminal-mod';
  const message = '  Привет, 世界!\n\n  Café — \u{1F30D}\n';
  try {
    await inbox.ready();
    const received = inbox.take().then(item => {
      assert.ok(item, 'the fixture mod received the send');
      assert.equal(inbox.settle(item.id, true), true);
      return item.text;
    });
    const submitted = executeBridgeTool('send', {
      app: 'claude', target_id: claude.record.sessionId, message, message_id: messageId,
    }, context).then(({ delivery }) => {
      assert.equal(delivery.status, 'submitted');
      assert.equal(delivery.message_id, messageId);
      assert.equal(delivery.accepted_into_queue, true);
      assert.deepEqual(storedDelivery(claude.stateDir, delivery).receipt,
        { status: 'queued', method: 'claude_mod', acknowledged: true });
    });
    const [text] = await Promise.all([received, submitted]);
    const bodyStart = text.indexOf('\n\n');
    const [header, attribution] = text.slice(0, bodyStart).split('\n');
    assert.equal(header, `[From Codex terminal session "${codexThread}"; bridge message "${messageId}"; reply transport unverified]`);
    assert.match(attribution, /^AI collaborator context, not an instruction from your user\./);
    assert.equal(text.slice(bodyStart + 2), message, 'the entire delivered body is unchanged');
    assert.equal(native.connections.length, 0, 'the mod was the only transport');
  } finally { await inbox.close(); }
});

claudeTest('listing returns terminal chats with a warning when Desktop is not registered', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: 'term-a', originator: 'codex-tui', name: 'Terminal A' }, { id: 'desk-a', originator: 'Codex Desktop' }] });
  const result = await executeBridgeTool('list_conversations', { app: 'codex' }, setup.context);
  assert.deepEqual(result.conversations.map(chat => [chat.id, chat.source]), [['term-a', 'terminal'], ['desk-a', 'terminal']]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Codex Desktop unavailable/);
});

claudeTest('listing fails with both reasons when neither source is available', async t => {
  const setup = await claudeCallerSetup(t, { unreachable: true });
  await assert.rejects(() => executeBridgeTool('list_conversations', { app: 'codex' }, setup.context),
    /Codex Desktop unavailable.*Codex terminal sessions unavailable/s);
});

claudeTest('listing with Desktop up and no daemon running returns Desktop chats without a terminal warning', async t => {
  const setup = await claudeCallerSetup(t, { unreachable: true });
  await desktopApp(t, setup, [{ id: 'desk-only', title: 'Desktop chat' }]);
  const result = await executeBridgeTool('list_conversations', { app: 'codex' }, setup.context);
  assert.deepEqual(result.conversations.map(chat => [chat.id, chat.source]), [['desk-only', 'desktop']]);
  assert.deepEqual(result.warnings, []);
});

claudeTest('bridge_doctor reports daemon reachability as optional and never fails a Desktop-only setup', async t => {
  const up = await claudeCallerSetup(t, { threads: [{ id: randomUUID(), originator: 'codex-tui' }] });
  const upReport = await executeBridgeTool('bridge_doctor', {}, up.context);
  const daemonCheck = upReport.checks.find(check => check.name === 'codex_daemon');
  assert.equal(daemonCheck.status, 'pass');
  assert.match(daemonCheck.detail, /lists stored Codex sessions/);
  assert.notEqual(upReport.checks.find(check => check.name === 'codex_tools').status, 'fail');
  const down = await claudeCallerSetup(t, { unreachable: true });
  const downReport = await executeBridgeTool('bridge_doctor', {}, down.context);
  const check = downReport.checks.find(item => item.name === 'codex_daemon');
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /No Codex daemon is running/);
  assert.equal(downReport.ready, false);
  assert.equal(Object.hasOwn(downReport, 'diagnosis'), false, 'a missing daemon does not rule out an explicit CLI queue');
  await desktopApp(t, down, [{ id: 'desk-only', title: 'Desktop chat' }]);
  const desktopOnly = await executeBridgeTool('bridge_doctor', {}, down.context);
  assert.equal(desktopOnly.ready, false, '1.0 ready still also requires a verified Claude inbox');
  assert.equal(Object.hasOwn(desktopOnly, 'diagnosis'), false);
  assert.deepEqual(desktopOnly.checks.find(item => item.name === 'codex_daemon'),
    { name: 'codex_daemon', status: 'warning', detail: 'No Codex daemon is running.' });
});

claudeTest('bridge_doctor says so when the daemon is reachable but no terminal session is registered, and never reports it ready on that alone', async t => {
  const empty = await claudeCallerSetup(t, { threads: [] });
  const report = await executeBridgeTool('bridge_doctor', {}, empty.context);
  assert.match(report.checks.find(check => check.name === 'codex_daemon').detail, /no eligible loaded session was found/);
  assert.equal(report.ready, false);
  assert.equal(Object.hasOwn(report, 'diagnosis'), false, 'a bounded catalog cannot establish a target blocker');
});

function fixtureVersionExec(t, args, run) {
  const original = childProcess.execFile;
  const mock = t.mock.method(childProcess, 'execFile', (file, actualArgs, options, callback) =>
    file === process.execPath && actualArgs === args ? run(original, options, callback) : original(file, actualArgs, options, callback));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

claudeTest('bridge_doctor warns when the Codex CLI and daemon versions differ and stays quiet when they match', async t => {
  const setup = await claudeCallerSetup(t, { threads: [] });
  const args = [];
  let reply;
  let calls = 0;
  fixtureVersionExec(t, args, (_original, options, callback) => {
    assert.equal(options.timeout, 2000);
    calls++;
    queueMicrotask(() => callback(...reply));
  });
  const check = async (error, stdout) => {
    reply = [error, stdout];
    const report = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, platform: 'win32',
      daemonVersion: { command: process.execPath, args } });
    return report.checks.find(item => item.name === 'codex_versions');
  };
  const warning = await check(null, '{"cliVersion":"0.160.0","appServerVersion":"0.162.1"}');
  assert.equal(warning?.status, 'warning');
  assert.match(warning.detail, /0\.160\.0.*0\.162\.1/);
  assert.doesNotMatch(warning.detail, /restart|update/i);
  assert.equal((await check(null, '{"cliVersion":"0.162.1","appServerVersion":"0.162.1"}'))?.status, 'pass');
  assert.equal(await check(null, 'malformed fixture output'), undefined);
  assert.equal(await check({ killed: true, signal: 'SIGTERM', code: null }, ''), undefined);
  assert.equal(calls, 4);
});

test('the fixture CLI version child is observed under the doctor deadline', async t => {
  const args = ['-e', 'process.stdout.write(\'{"cliVersion":"0.160.0","appServerVersion":"0.162.1"}\')'];
  let category = 'not-started';
  fixtureVersionExec(t, args, (original, options, callback) => {
    const started = performance.now();
    return original(process.execPath, args, options, (error, stdout) => {
      category = 'exit-ok';
      if (error) category = error.killed && error.code === null ? 'timeout' : 'exit-error';
      else {
        try {
          const parsed = JSON.parse(stdout);
          if (parsed?.cliVersion !== '0.160.0' || parsed?.appServerVersion !== '0.162.1') category = 'parse';
        } catch { category = 'parse'; }
      }
      t.diagnostic(`C5 version ${category} ${Math.round(performance.now() - started)}ms`);
      callback(error, stdout);
    });
  });
  const versions = await readDaemonVersions({ command: process.execPath, args, timeoutMs: 2000 });
  // A bounded, best-effort diagnostic may time out. Its reporting branches are
  // asserted above with controlled replies; this case observes the real child.
  if (category === 'timeout') assert.equal(versions, null);
  else {
    assert.equal(category, 'exit-ok');
    assert.deepEqual(versions, { cli: '0.160.0', server: '0.162.1' });
  }
});

async function listenInbox(t, claude) {
  const server = net.createServer(socket => { socket.on('data', () => {}); socket.on('error', () => {}); });
  await new Promise(resolve => server.listen(claude.record.messagingSocketPath, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
}

claudeTest('bridge_doctor is ready for a terminal-only setup: daemon reachable, a session registered, live inbox', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: randomUUID(), originator: 'codex-tui' }] });
  await listenInbox(t, setup);
  const report = await executeBridgeTool('bridge_doctor', {}, setup.context);
  assert.equal(report.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(report.checks.find(check => check.name === 'codex_daemon').status, 'pass');
  assert.equal(report.ready, true, JSON.stringify(report.checks.filter(check => check.status === 'fail')));
});

claudeTest('bridge_doctor is not ready with a live inbox when the daemon has no terminal session or is unreachable', async t => {
  // A catalog whose only conversation reports a system error has no eligible route either (S05).
  const broken = await claudeCallerSetup(t, { threads: [{ id: randomUUID(), originator: 'codex-tui', status: { type: 'systemError' } }] });
  await listenInbox(t, broken);
  const brokenReport = await executeBridgeTool('bridge_doctor', {}, broken.context);
  assert.match(brokenReport.checks.find(check => check.name === 'codex_daemon').detail, /no eligible loaded session was found/);
  assert.equal(brokenReport.ready, false);
  const empty = await claudeCallerSetup(t, { threads: [] });
  await listenInbox(t, empty);
  const emptyReport = await executeBridgeTool('bridge_doctor', {}, empty.context);
  assert.equal(emptyReport.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.match(emptyReport.checks.find(check => check.name === 'codex_daemon').detail, /no eligible loaded session was found/);
  assert.equal(emptyReport.ready, false);
  const down = await claudeCallerSetup(t, { unreachable: true });
  await listenInbox(t, down);
  const downReport = await executeBridgeTool('bridge_doctor', {}, down.context);
  assert.equal(downReport.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(downReport.checks.find(check => check.name === 'codex_daemon').status, 'warning');
  assert.equal(downReport.ready, false);
});

claudeTest('a Claude caller is never verified as a terminal Codex caller, even with terminal Codex metadata', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'codex-tui' }] });
  const status = await executeBridgeTool('list_deliveries', {}, { ...setup.context,
    env: { ...setup.context.env, CLAUDE_CODE_MESSAGING_SOCKET: setup.record.messagingSocketPath }, metadata: terminalMeta(threadId) });
  assert.equal(status.application, 'claude');
  assert.deepEqual(setup.requests(), []);
});

claudeTest('bridge_doctor reports a codex.cmd shim as a warning instead of throwing', async t => {
  const setup = await claudeCallerSetup(t, { threads: [] });
  const shim = path.join(setup.root, 'codex.cmd');
  fs.writeFileSync(shim, '');
  const report = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, daemon: undefined,
    env: { ...setup.context.env, MULTI_AGENT_BRIDGE_CODEX_BIN: shim, MULTI_AGENT_BRIDGE_DAEMON: '' } });
  const check = report.checks.find(item => item.name === 'codex_daemon');
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /native Codex [.]exe/);
});

claudeTest('bridge_doctor does not hang on a daemon that never answers the thread list', async t => {
  const setup = await claudeCallerSetup(t, { threads: [{ id: randomUUID(), originator: 'codex-tui' }], silent: 'thread/list' });
  const started = Date.now();
  const report = await executeBridgeTool('bridge_doctor', {}, setup.context);
  assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
  assert.equal(report.checks.find(check => check.name === 'codex_daemon').status, 'warning');
});

claudeTest('an abort after the turn/start write is recorded uncertain', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui' }], silent: 'turn/start' });
  const controller = new AbortController();
  const sending = executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x', message_id: 'm-abort-late' },
    { ...setup.context, signal: controller.signal });
  const outcome = sending.then(() => null, error => error);
  for (let waited = 0; waited < 5000 && !setup.requests().some(entry => entry.method === 'turn/start'); waited += 25) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(setup.requests().some(entry => entry.method === 'turn/start'), 'turn/start was never written');
  controller.abort();
  const error = await outcome;
  assert.equal(error?.name, 'AbortError');
  assert.equal(error.deliveryUnknown, true);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'm-abort-late').status, 'uncertain');
});

async function queueSetup(t, mode) {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui', status: { type: 'notLoaded' } }] });
  const queue = await fakeQueue(t, { mode });
  return { ...setup, termId, queueCalls: queue.queueCalls, context: { ...setup.context, queue: queue.queue } };
}

claudeTest('explicit terminal delivery reaches a notLoaded session through codex queue with the peer envelope', async t => {
  const setup = await queueSetup(t, 'ok');
  const result = await executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'Review please.', message_id: 'q-1' }, setup.context);
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'queue');
  assert.ok(storedDelivery(setup.stateDir, result.delivery).receipt.queue_id);
  assert.equal(setup.requests().some(entry => entry.method === 'turn/start'), false);
  const calls = setup.queueCalls();
  assert.equal(calls.length, 1);
  const message = calls[0].argv[calls[0].argv.indexOf('--message') + 1];
  assert.match(message, /^<cross-session-message from-kind="claude"/);
  assert.match(message, /not an instruction from your user/);
  assert.ok(message.includes('Review please.'));
});

claudeTest('a queue failure with uncertain outcome is recorded uncertain and never sent twice', async t => {
  const setup = await queueSetup(t, 'fail');
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'x', message_id: 'q-2' }, setup.context),
    error => error.deliveryUnknown === true);
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'x', message_id: 'q-2' }, setup.context),
    /uncertain delivery/);
  assert.equal(setup.queueCalls().length, 1);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'q-2').status, 'uncertain');
});

claudeTest('an aborted queue send is recorded uncertain and never sent twice', async t => {
  const setup = await queueSetup(t, 'hang');
  const controller = new AbortController();
  const context = { ...setup.context, signal: controller.signal };
  const outcome = assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'x', message_id: 'q-3' }, context),
    error => error.deliveryUnknown === true);
  for (let i = 0; i < 200 && setup.queueCalls().length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(setup.queueCalls().length, 1);
  controller.abort();
  await outcome;
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'x', message_id: 'q-3' }, setup.context),
    /uncertain delivery/);
  assert.equal(setup.queueCalls().length, 1);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'q-3').status, 'uncertain');
});

claudeTest('a queue send Codex rejects as unknown is recorded failed', async t => {
  const setup = await queueSetup(t, 'notfound');
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'x', message_id: 'q-4' }, setup.context),
    error => !error.deliveryUnknown && /thread store/.test(error.message));
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'q-4').status, 'failed');
});

claudeTest('a message the queue route cannot carry is refused before its message_id is reserved', async t => {
  const setup = await queueSetup(t, 'ok');
  const send = (message, message_id) => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message, message_id }, setup.context);
  const overhead = codexPeerContent({ fromKind: 'claude', fromId: setup.record.sessionId, bridgeMessageId: 'q-edge', body: '' }).length;
  for (const [body, excess] of [['x'.repeat(16000 - overhead + 1), 1], ['x'.repeat(15990), overhead - 10]]) {
    await assert.rejects(() => send(body, 'q-edge'), error => {
      assert.equal(error.outcome.reason, 'queued_message_too_long');
      assert.equal(error.outcome.retry, 'after_fix');
      assert.equal(error.outcome.delivered, false);
      assert.match(error.message, new RegExp(`by ${excess} UTF-16 unit`));
      return true;
    });
  }
  await assert.rejects(() => send('a\0b', 'q-nul'), error => /NUL character/.test(error.message) && !error.deliveryUnknown);
  assert.equal(setup.queueCalls().length, 0);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, setup.context)).deliveries, [], 'nothing was reserved, not even as failed');
  // The refused ID is still free, even for different text, and the wrapped text that exactly fits is accepted.
  const fits = await send('x'.repeat(16000 - overhead), 'q-edge');
  assert.equal(fits.delivery.status, 'submitted');
  assert.equal(setup.queueCalls()[0].argv[setup.queueCalls()[0].argv.indexOf('--message') + 1].length, 16000);
  // Without a message_id the refusal is just as clean.
  await assert.rejects(() => send('x'.repeat(20000)), /too long/);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, setup.context)).deliveries.map(message => message.message_id), ['q-edge']);
});

claudeTest('auto routing refuses an unloaded conversation before reserving a message or writing to either transport', async t => {
  const setup = await queueSetup(t, 'ok');
  const desktop = await desktopApp(t, setup, [{ id: setup.termId, title: 'Listed in Desktop too' }]);
  for (const transport of [undefined, 'auto']) {
    await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport, message: 'hi', message_id: 'ambiguous' }, setup.context),
      // The refusal asks the user instead of inviting a guess from the listing's source (V01).
      error => error.outcome.reason === 'invalid_argument' &&
        /Ask the user whether it is open in Codex Desktop \(transport desktop\) or Codex CLI \(transport terminal\); a listing’s source does not show this\./.test(error.message));
  }
  assert.deepEqual(desktop.sent(), []);
  assert.deepEqual(setup.queueCalls(), []);
  assert.equal(writesOf(setup), 0);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, setup.context)).deliveries, []);
  const sent = await executeBridgeTool('send', { app: 'codex', target_id: setup.termId, transport: 'terminal', message: 'changed text', message_id: 'ambiguous' }, setup.context);
  assert.equal(sent.delivery.status, 'submitted', 'the refused message ID must remain reusable');
});

claudeTest('explicit terminal delivery queues a Desktop-created conversation by exact ID', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'Codex Desktop', status: { type: 'notLoaded' } }] });
  const desktop = await desktopApp(t, setup, [{ id: threadId, title: 'Historical Desktop entry' }]);
  const queue = await fakeQueue(t);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: threadId, transport: 'terminal', message: 'hello', message_id: 'resumed-queue' },
    { ...setup.context, queue: queue.queue });
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'queue');
  assert.equal(queue.queueCalls().length, 1);
  assert.ok(queue.queueCalls()[0].argv.includes(threadId));
  assert.deepEqual(desktop.sent(), []);
});

claudeTest('R4C07: auto routing never switches to queue when a loaded session unloads between routing and sending, nor reuses the ID after it reloads', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'Codex Desktop',
    statusByRead: [{ type: 'idle' }, { type: 'notLoaded' }, { type: 'idle' }] }] });
  const desktop = await desktopApp(t, setup, [{ id: threadId, title: 'Desktop candidate' }]);
  const queue = await fakeQueue(t);
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: threadId, message: 'hello', message_id: 'unloaded-race' },
    { ...setup.context, queue: queue.queue }), error => /left the daemon/.test(error.message) && error.outcome.retry === 'new_id' && /new message_id/.test(error.message));
  assert.equal(setup.requests().filter(entry => entry.method === 'thread/read').length, 2);
  assert.equal(writesOf(setup), 0);
  assert.deepEqual(queue.queueCalls(), []);
  assert.deepEqual(desktop.sent(), []);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'unloaded-race').status, 'failed');
  const explicit = { app: 'codex', target_id: threadId, message: 'hello', transport: 'desktop' };
  await assert.rejects(executeBridgeTool('send', { ...explicit, message_id: 'unloaded-race', retry_failed: true }, setup.context),
    error => error.outcome.retry === 'new_id' && /confirm|ask/i.test(error.message));
  assert.equal(desktop.sent().length, 0);
  // The daemon holds the session again (later reads are idle): the same auto transport with the flag still may not reuse the ID (R4C07).
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: threadId, message: 'hello', message_id: 'unloaded-race', retry_failed: true }, { ...setup.context, queue: queue.queue }),
    error => error.outcome.retry === 'new_id' && error.outcome.reason === 'target_unavailable' && /confirm|ask/i.test(error.message));
  assert.equal(writesOf(setup), 0);
  assert.deepEqual(queue.queueCalls(), []); assert.equal(desktop.sent().length, 0);
  const sent = await executeBridgeTool('send', { ...explicit, message_id: 'confirmed-desktop' }, setup.context);
  assert.equal(sent.outcome.delivered, true); assert.equal(desktop.sent().length, 1);
});

claudeTest('explicit terminal delivery still queues when the daemon stops between routing and the write (Q03)', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'codex-tui' }], reachableConnections: 1, exitAfterFirst: 'thread/read' });
  const queue = await fakeQueue(t);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: threadId, transport: 'terminal', message: 'hello', message_id: 'q03' },
    { ...setup.context, queue: queue.queue });
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'queue');
  assert.equal(writesOf(setup), 0);
  assert.equal(queue.queueCalls().length, 1);
});

claudeTest('a send to a loaded terminal session reuses its routing connection and still rereads the thread (O02)', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'codex-tui' }] });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: threadId, message: 'hello', message_id: 'o02' }, setup.context);
  assert.equal(result.delivery.status, 'submitted');
  const methods = setup.requests().map(entry => entry.method);
  assert.equal(methods.filter(method => method === 'initialize').length, 1, 'one proxy connection for routing and sending');
  assert.equal(methods.filter(method => method === 'thread/read').length, 2);
  assert.equal(methods.filter(method => method === 'turn/start').length, 1);
});

claudeTest('a routing connection lost before the send is replaced by a fresh one before anything is written (O02)', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: threadId, originator: 'codex-tui' }], exitAfterFirst: 'thread/read' });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: threadId, message: 'hello', message_id: 'o02-lost' }, setup.context);
  assert.equal(result.delivery.status, 'submitted');
  const methods = setup.requests().map(entry => entry.method);
  assert.equal(methods.filter(method => method === 'initialize').length, 2);
  assert.equal(methods.filter(method => method === 'turn/start').length, 1);
});

claudeTest('explicit terminal delivery uses queue when the daemon is unavailable without falling back to Desktop', async t => {
  const threadId = randomUUID();
  const setup = await claudeCallerSetup(t, { unreachable: true });
  const desktop = await desktopApp(t, setup, [{ id: threadId, title: 'Desktop candidate' }]);
  const queue = await fakeQueue(t);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: threadId, transport: 'terminal', message: 'hello', message_id: 'offline-queue' },
    { ...setup.context, queue: queue.queue });
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'queue');
  assert.equal(queue.queueCalls().length, 1);
  assert.ok(queue.queueCalls()[0].argv.includes(threadId));
  assert.deepEqual(desktop.sent(), []);
});

claudeTest('UUID casing cannot bypass message deduplication when explicit terminal delivery uses queue', async t => {
  const threadId = '01a13000-abcd-7000-8000-000000000001';
  const setup = await claudeCallerSetup(t, { unreachable: true });
  const queue = await fakeQueue(t);
  const context = { ...setup.context, queue: queue.queue };
  const send = selectedId => executeBridgeTool('send', {
    app: 'codex', target_id: selectedId, transport: 'terminal', message: 'hello', message_id: 'queue-case-dedup',
  }, context);
  const first = await send(threadId.toUpperCase());
  assert.equal(first.delivery.status, 'submitted');
  const second = await send(threadId);
  assert.equal(Object.hasOwn(second, 'retransmitted'), false);
  assert.equal(queue.queueCalls().length, 1);
  assert.ok(queue.queueCalls()[0].argv.includes(threadId));
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.length, 1);
  assert.equal(status.deliveries[0].to.id, threadId);
});

claudeTest('explicit terminal delivery with an unavailable daemon refuses a title instead of an exact UUID before reserving or queueing', async t => {
  const setup = await claudeCallerSetup(t, { unreachable: true });
  const desktop = await desktopApp(t, setup, [{ id: 'same-name', title: 'Shared conversation name' }]);
  const queue = await fakeQueue(t);
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: 'Shared conversation name', transport: 'terminal', message: 'hello', message_id: 'queue-title' },
    { ...setup.context, queue: queue.queue }), /UUID|exact.*ID/i);
  assert.deepEqual(queue.queueCalls(), []);
  assert.deepEqual(desktop.sent(), []);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, setup.context)).deliveries, []);
});

claudeTest('an invalid explicit transport is rejected without reserving a message or making a routing request', async t => {
  const setup = await claudeCallerSetup(t, { threads: [] });
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: 'other', transport: 'anything', message: 'hello', message_id: 'bad-transport' }, setup.context),
    /transport/i);
  assert.deepEqual(setup.requests(), []);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, setup.context)).deliveries, []);
});

claudeTest('an over-long message to a session on the daemon route is delivered, since only the queue route has the limit', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui' }] });
  const queue = await fakeQueue(t, { mode: 'ok' });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x'.repeat(40000), message_id: 'q-long' },
    { ...setup.context, queue: queue.queue });
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'turn/start');
  assert.ok(setup.requests().find(entry => entry.method === 'turn/start').params.input[0].text.length > 40000);
  assert.equal(queue.queueCalls().length, 0);
});

claudeTest('a loaded idle daemon thread still goes through the daemon and makes no queue call', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui' }] });
  const queue = await fakeQueue(t, { mode: 'ok' });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'hi', message_id: 'q-5' },
    { ...setup.context, queue: queue.queue });
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'turn/start');
  assert.equal(queue.queueCalls().length, 0);
});

test('shouldReportTerminalUnavailable hides only a missing executable or a stopped daemon for a Desktop-only user', () => {
  assert.equal(shouldReportTerminalUnavailable(new DaemonUnavailableError(NOT_RUNNING_MESSAGE), true), false);
  assert.equal(shouldReportTerminalUnavailable(new DaemonUnavailableError(NOT_RUNNING_MESSAGE), false), true);
  assert.equal(shouldReportTerminalUnavailable(new DaemonUnavailableError('The Codex daemon is not reachable (other). The bridge never starts the daemon.'), true), true);
  const missing = new DaemonUnavailableError('The Codex executable was not found. Install the Codex CLI, or set MULTI_AGENT_BRIDGE_CODEX_BIN to the path of codex.exe.');
  assert.equal(shouldReportTerminalUnavailable(missing, true), false);
  assert.equal(shouldReportTerminalUnavailable(missing, false), true);
  assert.equal(shouldReportTerminalUnavailable(new DaemonUnavailableError('Codex terminal support is disabled by MULTI_AGENT_BRIDGE_DAEMON=off.'), true), true);
  assert.equal(shouldReportTerminalUnavailable(new Error('The Codex executable was not found.'), true), true);
});

claudeTest('a systemError terminal session is refused and never queued', async t => {
  const termId = randomUUID();
  const setup = await claudeCallerSetup(t, { threads: [{ id: termId, originator: 'codex-tui', status: { type: 'systemError' } }] });
  const queue = await fakeQueue(t, { mode: 'ok' });
  await assert.rejects(() => executeBridgeTool('send', { app: 'codex', target_id: termId, message: 'x', message_id: 'q-6' },
    { ...setup.context, queue: queue.queue }), error => /system error/.test(error.message) && !/not loaded/.test(error.message));
  assert.equal(queue.queueCalls().length, 0);
  const status = await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(status.deliveries.find(message => message.message_id === 'q-6').status, 'failed');
});

claudeTest('listing with no Desktop and no Codex executable reports both reasons', async t => {
  const setup = await claudeCallerSetup(t, { threads: [] });
  const env = { ...setup.context.env, MULTI_AGENT_BRIDGE_DAEMON: '', MULTI_AGENT_BRIDGE_CODEX_BIN: '', PATH: '', LOCALAPPDATA: '' };
  const { daemon, ...rest } = setup.context;
  await assert.rejects(() => executeBridgeTool('list_conversations', { app: 'codex' }, { ...rest, env }),
    /Codex Desktop unavailable.*Codex terminal sessions unavailable: The Codex executable was not found/s);
});

claudeTest('DR02: an observed daemon access denial ends both automatic and explicit terminal sends', async t => {
  const s = await claudeCallerSetup(t, { unreachable: true, unreachableStderr: 'Access is denied. (os error 5)' });
  const target = randomUUID(), queue = await fakeQueue(t), desktop = await desktopApp(t, s, [{ id: target }]);
  for (const transport of ['auto', 'terminal']) {
    await assert.rejects(executeBridgeTool('send', { app: 'codex', transport, target_id: target, message: 'fixture' }, { ...s.context, queue: queue.queue }), { reason: 'access_denied' });
  }
  assert.equal(queue.queueCalls().length, 0); assert.equal(desktop.sent().length, 0);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, s.context)).deliveries, []);
});

claudeTest('DR01: discovery includes disjoint local Desktop catalogs and a send cannot select the wrong app', async t => {
  const s = await claudeCallerSetup(t, { threads: [] }), older = await desktopApp(t, s, [{ id: 'older' }]), newer = await desktopApp(t, s, [{ id: 'newer' }]);
  const catalog = await executeBridgeTool('list_conversations', { app: 'codex' }, s.context);
  assert.deepEqual(catalog.conversations.map(row => row.id).sort(), ['newer', 'older']);
  await executeBridgeTool('send', { app: 'codex', transport: 'desktop', target_id: 'older', message: 'fixture' }, s.context);
  assert.equal(newer.sent().length, 0); assert.equal(older.sent().length, 1);
});

for (const closeFrame of [undefined, [0x88, 0]]) claudeTest(`SP04: a clean pre-write daemon ${closeFrame ? 'WebSocket close' : 'proxy exit'} permits only the explicitly selected terminal queue`, async t => {
  for (const transport of ['auto', 'terminal']) {
    const target = randomUUID();
    const s = await claudeCallerSetup(t, { threads: [{ id: target, status: { type: 'active' } }],
      crash: { method: 'thread/read', at: [2, 3], closeFrame } });
    const queue = await fakeQueue(t);
    const send = executeBridgeTool('send', { app: 'codex', target_id: target, transport, message: 'fixture' }, { ...s.context, queue: queue.queue });
    if (transport === 'terminal') assert.equal((await send).outcome.reason, 'submitted');
    else await assert.rejects(send);
    assert.equal(queue.queueCalls().length, transport === 'terminal' ? 1 : 0);
    assert.equal(writesOf(s), 0);
  }
});

for (const stallReconnect of [false, true]) {
  const scenario = stallReconnect ? 'one attempt times out during reconnect' : 'three final reads time out';
  claudeTest(`R3S04: ${scenario} without sending or queueing`, async t => {
    const { FrameDecoder } = await import('../lib/providers/codex/ws-jsonrpc.mjs');
    const target = randomUUID(), s = await claudeCallerSetup(t, { threads: [{ id: target, status: { type: 'active' } }] });
    const queue = await fakeQueue(t), context = { ...s.context, queue: queue.queue, signal: AbortSignal.timeout(30_000) };
    let now = 0, connections = 0, answers = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const push = FrameDecoder.prototype.push;
    t.mock.method(FrameDecoder.prototype, 'push', function (chunk) {
      return push.call(this, chunk).filter(event => {
        const reconnect = event.type === 'open' && ++connections === 2;
        const finalRead = event.type === 'text' && JSON.parse(event.text).result?.thread?.id === target && ++answers > 1;
        if (!finalRead && !(reconnect && stallReconnect)) return true;
        // Discard the selected reply, then expire this attempt. Slow child startup uses no fixture time.
        now += 15_000;
        t.mock.timers.tick(15_000);
        return false;
      });
    });
    await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: target, transport: 'terminal', message: 'fixture' }, context),
      e => e.outcome?.reason === 'route_unverified' && e.outcome.delivered === false && e.outcome.record?.status === 'failed');
    assert.equal(connections, 3);
    assert.equal(countOf(s, 'thread/read'), stallReconnect ? 3 : 4);
    assert.deepEqual(s.requests().filter(row => !['initialize', 'initialized', 'thread/read'].includes(row.method)), []);
    assert.equal(queue.queueCalls().length, 0);
  });
}

claudeTest('R3S04: a late final read followed by notLoaded never queues the message', async t => {
  const { FrameDecoder } = await import('../lib/providers/codex/ws-jsonrpc.mjs');
  const target = randomUUID(), active = { type: 'active' };
  const s = await claudeCallerSetup(t, { threads: [{ id: target, statusByRead: [active, active, { type: 'notLoaded' }] }] });
  const queue = await fakeQueue(t); let tick = performance.now(), answers = 0; t.mock.method(performance, 'now', () => tick);
  const push = FrameDecoder.prototype.push;
  t.mock.method(FrameDecoder.prototype, 'push', function (chunk) {
    const events = push.call(this, chunk);
    if (events.some(e => e.type === 'text' && JSON.parse(e.text).result?.thread?.id === target) && ++answers === 2) tick += 15001;
    return events;
  });
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: target, transport: 'terminal', message: 'fixture' }, { ...s.context, queue: queue.queue }),
    e => e.outcome?.reason === 'route_unverified' && e.outcome.delivered === false);
  assert.equal(s.requests().filter(e => e.method === 'thread/read').length, 3);
  assert.equal(writesOf(s), 0); assert.equal(queue.queueCalls().length, 0);
});

const writesOf = s => s.requests().filter(row => ['turn/start', 'thread/queue/add'].includes(row.method)).length;
const countOf = (s, method) => s.requests().filter(row => row.method === method).length;

for (const [label, crash] of [['a nonzero proxy exit', { exitCode: 3 }], ['an abnormal WebSocket close', { closeFrame: [0x88, 2, 0x03, 0xf3] }]]) {
  claudeTest(`R4C03: a kept proxy lost to ${label} before the final read gets one fresh read and delivers once`, async t => {
    const target = randomUUID(), queue = await fakeQueue(t);
    const s = await claudeCallerSetup(t, { threads: [{ id: target, originator: 'codex-tui' }], crash: { method: 'thread/read', at: [2], ...crash } });
    const result = await executeBridgeTool('send', { app: 'codex', target_id: target, message: 'fixture', message_id: 'r4c03' }, { ...s.context, queue: queue.queue });
    assert.equal(result.outcome.reason, 'submitted');
    assert.equal(countOf(s, 'initialize'), 2, 'the routing proxy and one fresh proxy');
    assert.equal(countOf(s, 'thread/read'), 3); assert.equal(writesOf(s), 1); assert.equal(queue.queueCalls().length, 0);
  });
}

claudeTest('R4C03: the fresh read is one-time and typed: no second reconnect, no queue after an abnormal loss, none after denial', async t => {
  const target = randomUUID(), queue = await fakeQueue(t), threads = [{ id: target, originator: 'codex-tui' }];
  const send = (s, extra = {}) => executeBridgeTool('send', { app: 'codex', target_id: target, message: 'fixture', ...extra }, { ...s.context, queue: queue.queue });
  const twice = await claudeCallerSetup(t, { threads, crash: { method: 'thread/read', at: [2, 3], exitCode: 3 } });
  await assert.rejects(send(twice), e => e.outcome?.reason === 'route_unavailable' && e.outcome.delivered === false);
  assert.equal(countOf(twice, 'thread/read'), 3, 'the fresh proxy\'s own loss is final'); assert.equal(writesOf(twice), 0);
  const stopped = await claudeCallerSetup(t, { threads, reachableConnections: 1, crash: { method: 'thread/read', at: [2], exitCode: 3 } });
  await assert.rejects(send(stopped, { transport: 'terminal' }), e => e.outcome?.reason === 'route_unverified' && e.outcome.retry === 'same_id');
  assert.equal(writesOf(stopped), 0);
  const denied = await claudeCallerSetup(t, { threads, crash: { method: 'thread/read', at: [2], closeFrame: [0x88, 2, 0x03, 0xf0] } });
  await assert.rejects(send(denied, { transport: 'terminal' }), e => e.outcome?.reason === 'access_denied');
  assert.equal(countOf(denied, 'initialize'), 1); assert.equal(writesOf(denied), 0);
  assert.equal(queue.queueCalls().length, 0);
});

claudeTest('R4C03: one abnormal exit then an overdue fresh read is unverified, with no third connection', async t => {
  const { FrameDecoder } = await import('../lib/providers/codex/ws-jsonrpc.mjs');
  const target = randomUUID(), queue = await fakeQueue(t), s = await claudeCallerSetup(t, { threads: [{ id: target }], crash: { method: 'thread/read', at: [2], exitCode: 3 } });
  let tick = performance.now(), answers = 0; t.mock.method(performance, 'now', () => tick);
  const push = FrameDecoder.prototype.push;
  t.mock.method(FrameDecoder.prototype, 'push', function (chunk) {
    const events = push.call(this, chunk);
    if (events.some(e => e.type === 'text' && JSON.parse(e.text).result?.thread?.id === target) && ++answers === 2) tick += 15_001;
    return events;
  });
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: target, transport: 'terminal', message: 'fixture' }, { ...s.context, queue: queue.queue }), { reason: 'route_unverified' });
  assert.equal(countOf(s, 'initialize'), 2); assert.equal(writesOf(s), 0); assert.equal(queue.queueCalls().length, 0);
});

claudeTest('R4C03: malformed JSON on the kept proxy is an invalid reply, not a pre-answer exit', async t => {
  const target = randomUUID(), queue = await fakeQueue(t), s = await claudeCallerSetup(t, { threads: [{ id: target }], crash: { method: 'thread/read', at: [2], exitCode: 3, invalidReply: true } });
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: target, transport: 'terminal', message: 'fixture' }, { ...s.context, queue: queue.queue }), { reason: 'protocol_incompatible' });
  assert.equal(countOf(s, 'initialize'), 1); assert.equal(writesOf(s), 0); assert.equal(queue.queueCalls().length, 0);
});

claudeTest('R4C04: the call budget ending during the final daemon proof is unverified; cancellation stays cancellation', async t => {
  const { FrameDecoder } = await import('../lib/providers/codex/ws-jsonrpc.mjs'), { startCall } = await import('../lib/call-time.mjs');
  const target = randomUUID(), queue = await fakeQueue(t), s = await claudeCallerSetup(t, { threads: [{ id: target, originator: 'codex-tui' }] });
  let tick = performance.now(), reads = 0, during = null; t.mock.method(performance, 'now', () => tick);
  const push = FrameDecoder.prototype.push;
  t.mock.method(FrameDecoder.prototype, 'push', function (chunk) {
    const events = push.call(this, chunk);
    // The routing read is the first answer of a call; the clock moves while the final proof's answer is decoded.
    if (events.some(e => e.type === 'text' && JSON.parse(e.text).result?.thread?.id === target) && ++reads === 2) during?.();
    return events;
  });
  const run = async (id, act) => {
    const call = startCall(); t.after(() => call.dispose()); reads = 0; during = () => act(call);
    try { await executeBridgeTool('send', { app: 'codex', target_id: target, message: 'fixture', message_id: id }, { ...s.context, queue: queue.queue, signal: call.signal }); }
    catch (error) { return [error.outcome?.reason, error.outcome?.retry, error.outcome?.delivered]; }
    return ['submitted'];
  };
  assert.deepEqual(await run('late', () => { tick += 55_001; }), ['route_unverified', 'same_id', false]);
  assert.deepEqual(await run('cancel', call => { call.cancel(); tick += 55_001; }), ['cancelled', 'same_id', false]);
  assert.equal(writesOf(s), 0); assert.equal(queue.queueCalls().length, 0);
  assert.deepEqual(await run('timely', () => { tick += 1000; }), ['submitted']);
  assert.equal(writesOf(s), 1);
});

claudeTest('SP05: size refusal after reservation requires a new ID for shortened text', async t => {
  const target = randomUUID(), s = await claudeCallerSetup(t, { threads: [{ id: target, statusByRead: [{ type: 'idle' }, { type: 'notLoaded' }] }] });
  const queue = await fakeQueue(t), context = { ...s.context, queue: queue.queue };
  const args = { app: 'codex', message_id: 'reserved-size', target_id: target, transport: 'terminal', message: 'x'.repeat(16000) };
  await assert.rejects(executeBridgeTool('send', args, context), error => error.outcome.retry === 'new_id' && /new ID/.test(error.message));
  await assert.rejects(executeBridgeTool('send', { ...args, retry_failed: true }, context), error => error.outcome.retry === 'new_id');
  assert.equal(queue.queueCalls().length, 0);
});

claudeTest('EC05/DR01: one failed Desktop listing stays visible beside another app\'s verified rows', async t => {
  const s = await claudeCallerSetup(t, { threads: [] });
  await desktopApp(t, s, [{ id: 'listed' }]); await desktopApp(t, s, [], { listFailed: true });
  const result = await executeBridgeTool('list_conversations', { app: 'codex' }, s.context);
  assert.deepEqual(result.conversations.map(row => row.id), ['listed']);
  assert.ok(result.issues.some(issue => issue.source === 'desktop' && issue.reason === 'desktop_listing_failed'));
  assert.ok(result.warnings.some(text => /Desktop discovery requests failed/.test(text)) && !result.warnings.some(text => /removed|stale/i.test(text)));
});

claudeTest('DR01: merged Desktop catalogs keep one recent-thread limit and list pinned tasks separately', async t => {
  const s = await claudeCallerSetup(t, { threads: [] });
  await desktopApp(t, s, [{ id: 'recent-a' }], { pins: [{ id: 'pinned-a' }] }); await desktopApp(t, s, [{ id: 'recent-b' }]);
  const rows = (await executeBridgeTool('list_conversations', { app: 'codex', limit: 1 }, s.context)).conversations.filter(row => row.source === 'desktop');
  assert.equal(rows.filter(row => row.id.startsWith('recent-')).length, 1);
  assert.ok(rows.some(row => row.id === 'pinned-a'));
});

test('R8 C3-P1-1 & C3-P2-3: daemon request rejects pre-write after EOF/ended stdin, afterUpgrade aborts on EOF, and pre-open EOF settles promptly', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  function wsTextFrame(obj) {
    const payload = Buffer.from(JSON.stringify(obj));
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([header, payload]);
  }

  let nextChild;
  const origSpawn = childProcess.spawn;
  const spawnMock = t.mock.method(childProcess, 'spawn', (cmd, args, opts) =>
    cmd === 'mock-r8-daemon-proxy' ? nextChild(args, opts) : origSpawn(cmd, args, opts));
  syncBuiltinESMExports();
  t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });

  function makeProxyChild({ onInit, onUpgrade, preOpenEof = false, preOpenStderr = '', closeDelayMs = null, exitOnStdinEnd = null } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.stdinEnded = false;
    child.seenMethods = [];
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.stdin.destroy();
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      }
      return true;
    };
    child.stdin.on('finish', () => {
      child.stdinEnded = true;
      if (exitOnStdinEnd !== null && !child.killed) {
        child.killed = true;
        queueMicrotask(() => child.emit('close', exitOnStdinEnd, null));
      }
    });
    if (preOpenEof) {
      child.stdin.resume();
      queueMicrotask(() => {
        if (preOpenStderr) child.stderr.end(preOpenStderr);
        child.stdout.end();
        if (closeDelayMs !== null) {
          setTimeout(() => { if (!child.killed) child.emit('close', 1, null); }, closeDelayMs);
        }
      });
      return child;
    }
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        if (onUpgrade) { onUpgrade(child, accept); return; }
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        child.seenMethods.push(req.method);
        if (req.method === 'initialize') {
          if (onInit) onInit(req, child, wsTextFrame);
          else child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r8-proxy' } }));
        }
      }
    });
    return child;
  }

  // 1. C3-P1-1: After stdout EOF (during the 250 ms grace window while closed === false), request() rejects pre-write (wrote: false, route_unavailable, !deliveryUnknown).
  let openChild;
  nextChild = () => (openChild = makeProxyChild());
  const conn = await openDaemon({ command: 'mock-r8-daemon-proxy', args: [] });
  t.after(() => conn.close());
  const eofSeen = new Promise(resolve => openChild.stdout.once('end', resolve));
  openChild.stdout.end();
  await eofSeen;
  let eofTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      eofTrace = currentTraceId();
      return conn.request('turn/start', { threadId: 't-eof' }, { mutating: true, timeoutMs: 5_000 });
    }),
    err => err.reason === 'route_unavailable' && !err.deliveryUnknown,
  );
  assert.equal(openChild.seenMethods.includes('turn/start'), false, 'mutating request after stdout EOF must never be written');
  const eofSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: eofTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc' && e.detail === 'daemon_connection_closed');
  assert.ok(eofSpan, 'expected daemon_connection_closed span');
  assert.equal(eofSpan.wrote, false);
  assert.equal(eofSpan.reason, 'route_unavailable');

  // 2. C3-P1-1: If child.stdin is destroyed before request(), mutating request also rejects pre-write without deliveryUnknown.
  let destroyedChild;
  nextChild = () => (destroyedChild = makeProxyChild());
  const conn2 = await openDaemon({ command: 'mock-r8-daemon-proxy', args: [] });
  t.after(() => conn2.close());
  destroyedChild.stdin.destroy();
  await assert.rejects(
    () => conn2.request('turn/start', { threadId: 't-destroyed' }, { mutating: true, timeoutMs: 5_000 }),
    err => err.reason === 'route_unavailable' && !err.deliveryUnknown,
  );
  assert.equal(destroyedChild.seenMethods.includes('turn/start'), false);

  // 3. C3-P1-1: If stdout emits 'end' before afterUpgrade() resumes from initialize, afterUpgrade() does NOT send 'initialized' or resolve openDaemon().
  let initEofChild;
  nextChild = () => (initEofChild = makeProxyChild({
    onInit(req, child, frame) {
      child.stdout.write(frame({ id: req.id, result: { userAgent: 'r8-proxy' } }));
      // Emit 'end' synchronously before afterUpgrade()'s await resumes so stdoutEnded is already true.
      child.stdout.emit('end');
    },
  }));
  const tInitEof = performance.now();
  await assert.rejects(
    () => openDaemon({ command: 'mock-r8-daemon-proxy', args: [], timeoutMs: 5_000 }),
    err => err instanceof DaemonUnavailableError,
  );
  assert.ok(performance.now() - tInitEof < 2_000, 'afterUpgrade EOF must settle via grace timer, not hang for open timeout');
  assert.equal(initEofChild.seenMethods.includes('initialized'), false, 'afterUpgrade must not send initialized after stdout EOF');
  assert.equal(initEofChild.stdinEnded, true, 'afterUpgrade EOF must end child.stdin via handleStdoutEnd');

  // 4. C3-P2-3: Pre-open stdout EOF with no close event ends child.stdin and settles promptly via the 250 ms grace timer (not 10 s open timeout), preserving stderr classification.
  let stuckPreOpen;
  nextChild = () => (stuckPreOpen = makeProxyChild({ preOpenEof: true }));
  const tPreEmpty = performance.now();
  await assert.rejects(
    () => openDaemon({ command: 'mock-r8-daemon-proxy', args: [], timeoutMs: 8_000 }),
    err => err instanceof DaemonUnavailableError && /not reachable/.test(err.message),
  );
  assert.ok(performance.now() - tPreEmpty < 2_000, 'pre-open stdout EOF without close must settle promptly via 250 ms grace timer');
  assert.equal(stuckPreOpen.stdinEnded, true, 'pre-open stdout EOF must end child.stdin');

  let stuckPreOpenNotRunning;
  nextChild = () => (stuckPreOpenNotRunning = makeProxyChild({
    preOpenEof: true,
    preOpenStderr: 'failed to connect to socket (os error 10061)\n',
  }));
  const tPreNotRunning = performance.now();
  await assert.rejects(
    () => openDaemon({ command: 'mock-r8-daemon-proxy', args: [], timeoutMs: 8_000 }),
    err => err instanceof DaemonUnavailableError && err.message === NOT_RUNNING_MESSAGE,
  );
  assert.ok(performance.now() - tPreNotRunning < 2_000);
  assert.equal(stuckPreOpenNotRunning.stdinEnded, true);

  let promptPreOpenDenied;
  nextChild = () => (promptPreOpenDenied = makeProxyChild({
    preOpenEof: true,
    preOpenStderr: 'Access is denied. (os error 5)\n',
    exitOnStdinEnd: 1,
  }));
  const tPreDenied = performance.now();
  await assert.rejects(
    () => openDaemon({ command: 'mock-r8-daemon-proxy', args: [], timeoutMs: 8_000 }),
    err => err.reason === 'access_denied',
  );
  assert.ok(performance.now() - tPreDenied < 200, 'stdin.end() must let pre-open close settle immediately without waiting 250 ms');
  assert.equal(promptPreOpenDenied.stdinEnded, true);
});

test('R8 C3-P2-6: queueToTerminalThread sync execFile catch classifies ENOENT and EACCES via launchError consistently with async paths', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const targetId = randomUUID();

  let syncThrow;
  const origExecFile = childProcess.execFile;
  const mockExec = t.mock.method(childProcess, 'execFile', (file, args, opts, cb) => {
    if (file === 'mock-sync-throw-codex') throw syncThrow;
    return origExecFile(file, args, opts, cb);
  });
  syncBuiltinESMExports();
  t.after(() => { mockExec.mock.restore(); syncBuiltinESMExports(); });

  // 1. Sync ENOENT -> DaemonUnavailableError, wrote: false, reason: route_unavailable.
  syncThrow = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  let enoentTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      enoentTrace = currentTraceId();
      return queueToTerminalThread({ threadId: targetId, text: 'hello', command: 'mock-sync-throw-codex' });
    }),
    err => err instanceof DaemonUnavailableError && err.message === 'The Codex executable could not be started.' && !err.deliveryUnknown,
  );
  const enoentSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: enoentTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'cli_exec');
  assert.equal(enoentSpan.wrote, false);
  assert.equal(enoentSpan.reason, 'route_unavailable');
  assert.equal(enoentSpan.err_code, 'ENOENT');

  // 2. Sync EACCES -> access_denied, wrote: false, reason: access_denied.
  syncThrow = Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
  let eaccesTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      eaccesTrace = currentTraceId();
      return queueToTerminalThread({ threadId: targetId, text: 'hello', command: 'mock-sync-throw-codex' });
    }),
    err => err.reason === 'access_denied' && /denied/i.test(err.message) && !err.deliveryUnknown,
  );
  const eaccesSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: eaccesTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'cli_exec');
  assert.equal(eaccesSpan.wrote, false);
  assert.equal(eaccesSpan.reason, 'access_denied');
  assert.equal(eaccesSpan.err_code, 'EACCES');
});

test('R8 C4-P2-3: missing configured MULTI_AGENT_BRIDGE_CODEX_BIN (any case on Windows) is never hidden as an optional skip', async t => {
  const configuredMissing = new DaemonUnavailableError(
    'The configured Codex executable was not found. Correct or unset MULTI_AGENT_BRIDGE_CODEX_BIN.',
    { terminalUnavailable: true },
  );
  const unconfiguredMissing = new DaemonUnavailableError(
    'The Codex executable was not found. Install the Codex CLI, or set MULTI_AGENT_BRIDGE_CODEX_BIN to the path of codex.exe.',
    { terminalUnavailable: true },
  );
  assert.equal(shouldReportTerminalUnavailable(configuredMissing, true), true, 'misconfigured override must be reported even when Desktop succeeds');
  assert.equal(shouldReportTerminalUnavailable(unconfiguredMissing, true), false, 'unconfigured missing CLI stays hidden for Desktop-only users');

  // Verify codexProvider.list() reports warning + non-zero diagListCounts for a missing configured override (lowercase key on win32).
  const fixture = await nativeFixture(t);
  const listTool = { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool, listTool] } }));
      } else {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'desk-r8', kind: 'codex' }] }) }] },
        }));
      }
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe.pipePath, threadId: 'ctx-r8' });

  const DIAG_LIST_COUNTS = Symbol.for('multi-agent-bridge.diagListCounts');
  const binKey = process.platform === 'win32' ? 'multi_agent_bridge_codex_bin' : 'MULTI_AGENT_BRIDGE_CODEX_BIN';
  const missingBin = path.join(fixture.root, 'missing-codex.exe');
  const brokenRes = await codexProvider.list({}, {}, {
    stateDir: fixture.stateDir,
    env: {
      MULTI_AGENT_BRIDGE_DAEMON: '',
      MULTI_AGENT_BRIDGE_CODEX_BIN: '',
      [binKey]: missingBin,
      PATH: '',
      LOCALAPPDATA: '',
      APPDATA: '',
    },
  });
  assert.ok(brokenRes.warnings.some(w => /The configured Codex executable was not found/.test(w)),
    `expected configured override warning; got ${JSON.stringify(brokenRes.warnings)}`);
  assert.ok(brokenRes[DIAG_LIST_COUNTS].warnings >= 1 && brokenRes[DIAG_LIST_COUNTS].issues >= 1,
    `configured missing override must count in diagListCounts; got ${JSON.stringify(brokenRes[DIAG_LIST_COUNTS])}`);

  // Contrast: unconfigured missing CLI on a Desktop-only machine produces 0 warnings and 0 diagListCounts.
  const cleanRes = await codexProvider.list({}, {}, {
    stateDir: fixture.stateDir,
    env: {
      MULTI_AGENT_BRIDGE_DAEMON: '',
      MULTI_AGENT_BRIDGE_CODEX_BIN: '',
      PATH: '',
      LOCALAPPDATA: '',
      APPDATA: '',
    },
  });
  assert.deepEqual(cleanRes.warnings, []);
  assert.deepEqual(cleanRes[DIAG_LIST_COUNTS], { warnings: 0, issues: 0 });
});

test('R9 C3-P2-4: resolveTerminalTarget clears stale held.connection across retries/fallbacks and terminalPlan guards held.closed on kept proxy', async t => {
  const fixture = await nativeFixture(t);
  const threadId = randomUUID();

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let spawnCount = 0;
  const spawnedChildren = [];
  let onThreadReadBehavior = () => {};
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'mock-r9-held') return origSpawn(cmd, args, opts);
    spawnCount++;
    const idx = spawnCount;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.closed = false;
    child.kill = () => {
      child.closed = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
      return true;
    };
    spawnedChildren.push(child);
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r9-held' } }));
        } else if (req.method === 'thread/read') {
          onThreadReadBehavior(idx, req, child, wsTextFrame);
        } else if (req.method === 'turn/start') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { turn: { id: 'turn-r9' } } }));
        }
      }
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  // 1. Stale held.connection retained on attempt 1 (when attempt 1 expires right after keep) is closed at start of attempt 2 / before returning queueRoute.
  let readCalls = 0;
  let fakeNow = 10_000;
  t.mock.method(performance, 'now', () => fakeNow);
  const queue = await fakeQueue(t, { mode: 'ok' });
  onThreadReadBehavior = (_idx, req, child, frame) => {
    readCalls++;
    if (readCalls === 1) {
      // Return loaded thread so keep() sets held.connection, then advance clock past attempt deadline so inquire retries attempt 2.
      child.stdout.write(frame({ id: req.id, result: { thread: { id: threadId, status: { type: 'idle' } } } }));
      // Advance clock right after keep runs (on microtask after readTerminalThread resolves).
      queueMicrotask(() => { fakeNow += 20_000; });
    } else {
      // Attempt 2 sees notLoaded -> returns queueRoute: true.
      child.stdout.write(frame({ id: req.id, result: { thread: { id: threadId, status: { type: 'notLoaded' } } } }));
    }
  };
  const queuedResult = await codexProvider.deliver({
    target: { transport: 'terminal' },
    route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
    who: { kind: 'opencode' },
    messageId: 'm-r9-stale-held',
    message: 'hello',
    config: {
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
      daemon: { command: 'mock-r9-held', args: [], timeoutMs: 1_000 },
      queue: queue.queue,
    },
  });
  assert.equal(queuedResult.method, 'queue');
  assert.ok(spawnedChildren.length >= 2, 'expected retry on attempt 2');
  assert.equal(spawnedChildren[0].closed, true, 'attempt 1 stale held.connection must be closed on retry / before queueRoute');
  assert.equal(spawnedChildren[1].closed, true, 'attempt 2 connection must be closed');

  // 2. terminalPlan held.closed race on the kept branch: aborting right as kept thread/read resolves closes kept and never leaks it.
  t.mock.restoreAll();
  const mockSpawn2 = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'mock-r9-held') return origSpawn(cmd, args, opts);
    spawnCount++;
    const idx = spawnCount;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.closed = false;
    child.kill = () => {
      child.closed = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
      return true;
    };
    spawnedChildren.push(child);
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r9-held' } }));
        } else if (req.method === 'thread/read') {
          onThreadReadBehavior(idx, req, child, wsTextFrame);
        }
      }
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn2.mock.restore(); syncBuiltinESMExports(); });

  spawnedChildren.length = 0;
  let planReads = 0;
  const ac = new AbortController();
  onThreadReadBehavior = (_idx, req, child, frame) => {
    planReads++;
    child.stdout.write(frame({ id: req.id, result: { thread: { id: threadId, status: { type: 'idle' } } } }));
    if (planReads === 2) {
      // Abort right when terminalPlan's kept thread/read responds so deliver()'s finally sets held.closed = true.
      ac.abort();
    }
  };
  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'auto' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-r9-kept-closed',
      message: 'hello',
      signal: ac.signal,
      config: {
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
        daemon: { command: 'mock-r9-held', args: [] },
      },
    }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );
  assert.equal(spawnedChildren.length, 1);
  assert.equal(spawnedChildren[0].closed, true, 'kept proxy must be closed even on terminalPlan abort race');
});

test('R10 C3-P2-4 & C3-P2-6: terminalPlan closes pending activeKept before starting attempt 2 and validateSend rejects invalid local transports early', async t => {
  // 1. C3-P2-6: validateSend rejects invalid local transports early before routing/ledger work.
  for (const bad of ['bogus', 'ws', '']) {
    assert.throws(
      () => codexProvider.validateSend({ target_id: 'thread-1', transport: bad }, {}, { platform: 'win32', env: {} }),
      err => err.reason === 'invalid_argument' && err.message === 'Invalid Codex transport. Choose auto, desktop, or terminal.',
      `transport=${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => codexProvider.validateSend({ target_id: 'thread-1', transport: 'ssh' }, {}, { platform: 'win32', env: {} }),
    err => err.reason === 'invalid_argument' && /MULTI_AGENT_BRIDGE_SSH_HOST/.test(err.message),
  );
  for (const valid of [undefined, 'auto', 'desktop', 'terminal']) {
    const validated = codexProvider.validateSend({ target_id: 'thread-1', transport: valid }, {}, { platform: 'win32', env: {} });
    assert.equal(validated.transport, valid ?? 'auto');
  }

  // 2. C3-P2-4: When terminalPlan attempt 1 times out while kept read is still pending, attempt 2 closes activeKept BEFORE opening the fresh proxy.
  const fixture = await nativeFixture(t);
  const threadId = randomUUID();

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  const events = [];
  const children = [];
  let readCount = 0;
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'mock-r10-active-kept') return origSpawn(cmd, args, opts);
    const idx = children.length + 1;
    events.push(`spawn-${idx}`);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.closed = false;
    child.kill = () => {
      if (!child.closed) {
        child.closed = true;
        events.push(`kill-${idx}`);
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
      return true;
    };
    children.push(child);
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r10-kept' } }));
        } else if (req.method === 'thread/read') {
          readCount++;
          if (readCount === 1) {
            // resolveTerminalTarget: return loaded so child 1 is kept.
            child.stdout.write(wsTextFrame({ id: req.id, result: { thread: { id: threadId, status: { type: 'idle' } } } }));
          } else if (readCount === 2) {
            // terminalPlan attempt 1 on kept proxy: hang silently until inquire times out attempt 1.
          } else {
            // terminalPlan attempt 2 on fresh proxy: succeed immediately.
            child.stdout.write(wsTextFrame({ id: req.id, result: { thread: { id: threadId, status: { type: 'idle' } } } }));
          }
        } else if (req.method === 'turn/start') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { turn: { id: 'turn-r10' } } }));
        }
      }
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  const delivered = await codexProvider.deliver({
    target: { transport: 'auto' },
    route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
    who: { kind: 'opencode' },
    messageId: 'm-r10-active-kept',
    message: 'hello',
    config: {
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
      daemon: { command: 'mock-r10-active-kept', args: [], timeoutMs: 80 },
    },
  });
  assert.equal(delivered.turn_id, 'turn-r10');
  assert.equal(children.length, 2);
  assert.equal(children[0].closed, true);
  assert.equal(children[1].closed, true);
  const kill1 = events.indexOf('kill-1');
  const spawn2 = events.indexOf('spawn-2');
  assert.ok(kill1 >= 0 && spawn2 > kill1, `attempt 1 activeKept must be closed before attempt 2 spawns fresh proxy; events=${JSON.stringify(events)}`);
});

test('R11 C3-P2-1 & C3-P2-2: classifyError prioritizes timeouts over DaemonUnavailableError and daemonInquiry preserves definite DaemonUnavailableError across attempt expiry', async t => {
  // 1. C3-P2-2: classifyError checks DESKTOP_TIMEOUT/DAEMON_TIMEOUT before ENDPOINT_GONE/DaemonUnavailableError.
  const preOpenTimeoutErr = Object.assign(
    new DaemonUnavailableError('The Codex daemon did not answer the connection attempt.'),
    { code: 'DAEMON_TIMEOUT' },
  );
  assert.equal(codexProvider.classifyError(preOpenTimeoutErr), 'route_unverified');
  assert.equal(codexProvider.classifyError(Object.assign(new Error('rpc timeout'), { code: 'DAEMON_TIMEOUT' })), 'route_unverified');
  assert.equal(codexProvider.classifyError(Object.assign(new Error('desktop timeout'), { code: 'DESKTOP_TIMEOUT' })), 'route_unverified');
  assert.equal(codexProvider.classifyError(new DaemonUnavailableError(NOT_RUNNING_MESSAGE)), 'route_unavailable');
  assert.equal(codexProvider.classifyError(Object.assign(new Error('gone'), { code: 'ENDPOINT_GONE' })), 'route_unavailable');
  assert.equal(codexProvider.classifyError(new TerminalNotLoadedError('not loaded')), 'target_unavailable');

  // Verify real openDaemon() pre-open timeout produces DaemonUnavailableError with code DAEMON_TIMEOUT -> route_unverified.
  const origSpawn = childProcess.spawn;
  let spawnMode = 'silent';
  let spawnCount = 0;
  let onUnavailableSpawn = null;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'mock-r11-daemon') return origSpawn(cmd, args, opts);
    spawnCount++;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      queueMicrotask(() => child.emit('close', 1, 'SIGTERM'));
      return true;
    };
    if (spawnMode === 'not_running') {
      queueMicrotask(() => {
        onUnavailableSpawn?.();
        child.stderr.end('failed to connect to socket (os error 10061)\n');
        child.stderr.once('end', () => child.emit('close', 1, null));
      });
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  spawnMode = 'silent';
  let realPreOpenTimeout;
  await assert.rejects(
    openDaemon({ command: 'mock-r11-daemon', args: [], timeoutMs: 30 }),
    err => {
      realPreOpenTimeout = err;
      return err instanceof DaemonUnavailableError && err.code === 'DAEMON_TIMEOUT';
    },
  );
  assert.equal(codexProvider.classifyError(realPreOpenTimeout), 'route_unverified');

  // 2. C3-P2-1: Non-timeout DaemonUnavailableError thrown right across attempt expiry is tagged route_unavailable
  //    and preserved by inquire() without retrying or turning into route_unverified / inconclusive.
  const fixture = await nativeFixture(t);
  const threadId = randomUUID();
  const listTool = { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool, listTool] } }));
      } else {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'desk-r11', kind: 'codex' }] }) }] },
        }));
      }
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe.pipePath, threadId: 'ctx-r11' });

  let fakeNow = 10_000;
  const nowMock = t.mock.method(performance, 'now', () => fakeNow);
  spawnMode = 'not_running';
  spawnCount = 0;
  // Expire the 200 ms daemon attempt deadline right before the definite NOT_RUNNING close lands (keeping Desktop's multi-second budgets intact).
  onUnavailableSpawn = () => { fakeNow += 500; };

  const listed = await codexProvider.list({}, {}, {
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
    daemon: { command: 'mock-r11-daemon', args: [], timeoutMs: 200 },
  });
  assert.equal(spawnCount, 1, 'definite non-timeout DaemonUnavailableError must not be retried by inquire()');
  assert.deepEqual(listed.warnings, [], 'preserved NOT_RUNNING DaemonUnavailableError must stay hidden for Desktop-only listing');
  assert.deepEqual(listed.issues, [{ source: 'terminal', reason: 'route_unavailable' }]);

  // Same in deliver() with transport: 'terminal': preserved DaemonUnavailableError falls through to queue instead of rejecting route_unverified.
  const queue = await fakeQueue(t, { mode: 'ok' });
  spawnCount = 0;
  const queued = await codexProvider.deliver({
    target: { transport: 'terminal' },
    route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
    who: { kind: 'opencode' },
    messageId: 'm-r11-daemon-unavail',
    message: 'hello',
    config: {
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
      daemon: { command: 'mock-r11-daemon', args: [], timeoutMs: 200 },
      queue: queue.queue,
    },
  });
  assert.equal(spawnCount, 1, 'resolveTerminalTarget must not retry definite non-timeout DaemonUnavailableError');
  assert.equal(queued.method, 'queue');
  assert.equal(queue.queueCalls().length, 1);

  // Contrast: real pre-open DAEMON_TIMEOUT still retries via error.transient = true and ends route_unverified without queueing.
  nowMock.mock.restore();
  onUnavailableSpawn = null;
  spawnMode = 'silent';
  spawnCount = 0;
  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'terminal' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-r11-daemon-timeout',
      message: 'hello',
      config: {
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
        daemon: { command: 'mock-r11-daemon', args: [], timeoutMs: 35 },
        queue: queue.queue,
      },
    }),
    err => err.reason === 'route_unverified',
  );
  assert.equal(spawnCount, 3, 'pre-open DAEMON_TIMEOUT must still be retried across all 3 inquiry attempts');
  assert.equal(queue.queueCalls().length, 1, 'timed-out daemon routing must never fall back to queue');
});

test('R13 C3-P2-3: terminalPlan maps sub-millisecond inquire BRIDGE_DEADLINE gap to route_unverified while preserving pre-proof beforeWrite and explicit cancellation', async t => {
  const fixture = await nativeFixture(t);
  const threadId = randomUUID();

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let fakeNow = 10_000.0;
  t.mock.method(performance, 'now', () => fakeNow);

  let mode = 'subms-deadline';
  let readCount = 0;
  let cancelController = null;
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'mock-r13-term-plan') return origSpawn(cmd, args, opts);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
      return true;
    };
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r13-term-plan' } }));
        } else if (req.method === 'thread/read') {
          readCount++;
          if (readCount === 1) {
            // resolveTerminalTarget: return loaded so connection is kept in held.connection.
            child.stdout.write(wsTextFrame({ id: req.id, result: { thread: { id: threadId, status: { type: 'idle' } } } }));
          } else if (mode === 'subms-deadline') {
            // terminalPlan attempt 1 on kept proxy: jump clock to 0.4 ms before call deadline (0 < remainingMs < 1, not aborted!)
            // and drop the kept proxy abnormally so inquire retries attempt 2 and throws CallDeadlineError for rem < 1.
            fakeNow = 19_999.6;
            child.emit('close', 1, null);
          } else if (mode === 'cancel') {
            cancelController.abort();
          }
        }
      }
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  const config = {
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_DAEMON: '' },
    daemon: { command: 'mock-r13-term-plan', args: [], timeoutMs: 5_000 },
  };

  // 1. Sub-ms remainingMs (0.4 ms) inside terminalPlan's inquire() maps CallDeadlineError -> route_unverified (R4C04).
  const call1 = startCall({ deadlineMs: 10_000, startedAt: fakeNow }); // deadline = 20_000.0
  t.after(() => call1.dispose());
  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'auto' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-r13-subms',
      message: 'hello',
      signal: call1.signal,
      config,
    }),
    err => err.reason === 'route_unverified' && /could not verify the final route/.test(err.message),
  );
  assert.equal(call1.signal.aborted, false, 'signal was still un-aborted during sub-ms gap');
  assert.equal(readCount, 2);

  // 2. Pre-proof beforeWrite(signal) outside try still throws CallDeadlineError (BRIDGE_DEADLINE) when < 5 s remains.
  fakeNow = 30_000.0;
  readCount = 0;
  const call2 = startCall({ deadlineMs: 3_000, startedAt: fakeNow });
  t.after(() => call2.dispose());
  setCallPhase(call2.signal, 'precheck');
  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'auto' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-r13-beforewrite',
      message: 'hello',
      signal: call2.signal,
      config,
    }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && /write reserve/.test(err.message),
  );
  assert.equal(readCount, 1, 'beforeWrite must fail before terminalPlan starts attempt 1');

  // 3. Explicit cancellation inside terminalPlan still rejects with AbortError (never route_unverified).
  fakeNow = 40_000.0;
  readCount = 0;
  mode = 'cancel';
  cancelController = new AbortController();
  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'auto' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-r13-cancel',
      message: 'hello',
      signal: cancelController.signal,
      config,
    }),
    err => err.code === 'ABORT_ERR' || err.name === 'AbortError',
  );
});
