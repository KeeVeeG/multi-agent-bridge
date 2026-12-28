import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { diagEvent, diagSpan, MAX_READ_SEGMENT_BYTES, parseLogConfig, readDiagnosticEvents, resetDiagnosticsCache, runWithDiagContext } from '../lib/diagnostics.mjs';
import { CallDeadlineError, callPhaseOf, inquire, startCall } from '../lib/call-time.mjs';
import { errorOutcome, failure, sendErrorText } from '../lib/outcome.mjs';
import { withStateLockAsync } from '../lib/state-lock.mjs';
import { runAntigravityCallerHook } from '../hooks/antigravity-caller.mjs';
import { recordAntigravityCaller } from '../lib/providers/antigravity/caller.mjs';
import { canonicalClaudeSocket, resolveClaudeCaller, resolveClaudeSession, sendToClaude, probeClaudeInbox } from '../lib/providers/claude/sessions.mjs';
import { listCodexTools, sendToCodex } from '../lib/providers/codex/desktop.mjs';
import { openDaemon } from '../lib/providers/codex/daemon.mjs';
import { getMessages, getSession } from '../lib/store.mjs';
import { getCodexHosts, publishCodexHost } from '../lib/providers/codex/host.mjs';
import { fakeDaemon, fakeQueue } from './codex-daemon-helpers.mjs';
import { encodeFrame, mockPipe, nativeFixture, messageTool } from './native-helpers.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';

const windowsOnly = { skip: process.platform !== 'win32' && 'Claude registry fixtures require Windows named pipes.' };
const nativeIdentityOnly = { skip: !['win32', 'darwin'].includes(process.platform) && 'Verified Claude processes require Windows or macOS.' };
const memoStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const staleStart = process.platform === 'win32' ? '133700000000000001' : 'Thu Oct  8 02:03:05 2026';
const listTool = { name: 'list_threads', namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };

function answer(socket, id, result) {
  socket.write(encodeFrame({ jsonrpc: '2.0', id, result }));
}

async function claudeFixture(t, onMessage, { entrypoint = 'claude-desktop', procStart = memoStart } = {}) {
  const fixture = await nativeFixture(t);
  const inbox = await mockPipe(t, { onMessage });
  const registryDir = path.join(fixture.root, 'claude-registry');
  fs.mkdirSync(registryDir);
  const record = { pid: process.pid, sessionId: randomUUID(), entrypoint, procStart,
    pidDomain: process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : process.platform,
    messagingSocketPath: inbox.pipePath, cwd: fixture.cwd, name: 'Fixture Code session' };
  const token = '1234567890abcdef'.repeat(2);
  const recordPath = path.join(registryDir, `${record.pid}.json`);
  fs.writeFileSync(recordPath, JSON.stringify(record));
  const keyHash = createHash('sha256').update(canonicalClaudeSocket(inbox.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${record.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: token, [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart, pidDomain: record.pidDomain,
  }));
  const processProbe = async pid => pid === record.pid ? { start: memoStart } : { missing: true };
  return { ...fixture, inbox, registryDir, record, recordPath, token, processProbe };
}

test('doctor reports missing configuration without registering a host or creating state', async t => {
  const fixture = await nativeFixture(t);
  const result = await executeBridgeTool('bridge_doctor', {}, { env: {}, stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent-registry'), parentPid: 2_147_483_647 });
  assert.equal(result.application, 'unknown');
  assert.equal(result.ready, false);
  assert.equal(result.checks.find(check => check.name === 'caller').status, 'fail');
  assert.deepEqual(result.diagnosis, { reason: 'caller_invalid',
    next_action: 'Run bridge_doctor from the intended open conversation with the bridge enabled.' });
  assert.equal(result.checks.find(check => check.name === 'state_directory').status, 'warning');
  assert.equal(fs.existsSync(fixture.stateDir), false);
  assert.doesNotMatch(JSON.stringify(result), /state_directory"\s*:\s*"|pipePath|socketPath|peerToken|procStart|pidDomain/);
  assert.ok(result.checks.every(check => Object.keys(check).sort().join(',') === 'detail,name,status'));
});

test('R4O02: a pipe and startup task without per-call metadata or a verified Claude parent cannot identify the caller', windowsOnly, async t => {
  const f = await claudeFixture(t), env = { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, CODEX_THREAD_ID: 'startup-only', MULTI_AGENT_BRIDGE_DAEMON: 'off' };
  const context = { ...f, env, parentPid: 2147483647 };
  const report = await executeBridgeTool('bridge_doctor', {}, context), caller = report.checks.find(c => c.name === 'caller');
  assert.equal(caller.status, 'fail'); assert.match(caller.detail, /Codex task context/); assert.match(report.diagnosis.next_action, /conversation|task/);
  await assert.rejects(executeBridgeTool('bridge_panel', {}, context), e => e.reason === 'caller_invalid' && /Codex task context/.test(e.message));
  assert.deepEqual(getCodexHosts({ stateDir: f.stateDir }), []);
  await assert.rejects(executeBridgeTool('bridge_panel', {}, { ...context, parentPid: process.pid }), { reason: 'wrong_tool' }); // The inherited pipe does not override a verified Claude parent.
});

// The generated Claude launcher passes each optional setting as `${NAME:-}`, so an unset socket arrives as exactly "".
const claudeLauncher = JSON.parse(fs.readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).mcpServers['multi-agent-bridge'];
const launchedEnv = inherited => ({ ...inherited, ...Object.fromEntries(Object.entries(claudeLauncher.env)
  .map(([name, value]) => [name, value.replace(/\$\{(\w+):-([^}]*)\}/g, (_, key, fallback) => inherited[key] || fallback)])) });

test('R5G01: the generated launcher\'s empty optional socket is absence, with or without an inherited Codex pipe', windowsOnly, async t => {
  const f = await claudeFixture(t);
  assert.equal(claudeLauncher.env.CLAUDE_CODE_MESSAGING_SOCKET, '${CLAUDE_CODE_MESSAGING_SOCKET:-}');
  for (const inherited of [{}, { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, CODEX_THREAD_ID: 'startup-only' }]) {
    const env = launchedEnv({ ...inherited, MULTI_AGENT_BRIDGE_DAEMON: 'off' });
    assert.equal(env.CLAUDE_CODE_MESSAGING_SOCKET, '');
    const context = { stateDir: f.stateDir, registryDir: f.registryDir, processProbe: f.processProbe, parentPid: f.record.pid, env };
    assert.equal((await resolveClaudeCaller({ registryDir: f.registryDir, parentPid: f.record.pid, socketPath: '', probe: f.processProbe })).sessionId, f.record.sessionId);
    const report = await executeBridgeTool('bridge_doctor', {}, context);
    assert.equal(report.application, 'claude'); assert.equal(report.checks.find(c => c.name === 'caller').status, 'pass');
    assert.equal((await executeBridgeTool('list_deliveries', {}, context)).sender_id, f.record.sessionId);
    await assert.rejects(executeBridgeTool('bridge_panel', {}, context), { reason: 'wrong_tool' });
    // Only the exact empty fallback is absence: every other socket, parent, proof and stop stays fail-closed.
    const refused = async (change, reason, pattern) => assert.rejects(executeBridgeTool('list_deliveries', {}, { ...context, ...change }),
      e => e.reason === reason && (!pattern || pattern.test(e.message)));
    for (const socket of [' ', '\t', 'not-a-pipe', `${f.inbox.pipePath} `]) await refused({ env: { ...env, CLAUDE_CODE_MESSAGING_SOCKET: socket } }, 'caller_invalid', /invalid messaging socket/);
    await refused({ env: { ...env, CLAUDE_CODE_MESSAGING_SOCKET: `\\\\.\\pipe\\other-${randomUUID()}` } }, 'caller_invalid', /does not match/);
    await refused({ parentPid: 2147483647 }, 'caller_invalid');
    await refused({ processProbe: async () => ({ start: staleStart }) }, 'caller_invalid');
    await refused({ processProbe: async () => { throw Object.assign(new Error('fixture timeout'), { transient: true }); } }, 'caller_unverified');
    await refused({ processProbe: async () => { throw Object.assign(new Error('Access is denied.'), { code: 'EACCES' }); } }, 'identity_check_unavailable');
    await assert.rejects(executeBridgeTool('list_deliveries', {}, { ...context, signal: AbortSignal.abort() }), { name: 'AbortError' });
  }
  assert.equal(f.inbox.messages.length, 0);
  assert.deepEqual(getCodexHosts({ stateDir: f.stateDir }), []);
});

test('R4O03: an unsaved missing current pipe is not described as a saved earlier launch', windowsOnly, async t => {
  const f = await nativeFixture(t), env = { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, MULTI_AGENT_BRIDGE_DAEMON: 'off' };
  const report = await executeBridgeTool('bridge_doctor', {}, { env, stateDir: f.stateDir, registryDir: path.join(f.root, 'absent'), parentPid: 2147483647 });
  const detail = name => report.checks.find(c => c.name === name).detail;
  assert.match(detail('codex_registry'), /No Codex Desktop registration/);
  for (const name of ['codex_context','codex_tools']) { assert.match(detail(name), /1 endpoint is not present/); assert.doesNotMatch(detail(name), /saved|earlier launch/i); }
});

for (const entrypoint of ['claude-desktop', 'cli', 'sdk-cli']) test(`doctor validates ${entrypoint} endpoints without sending model messages and registers its verified Codex caller`, windowsOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { entrypoint });
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
    else {
      assert.equal(message.params.tool, 'list_threads');
      answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText',
        text: JSON.stringify({ threads: [] }) }] });
    }
  } });
  const context = { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe };
  const result = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(result.application, 'codex');
  assert.equal(result.ready, true);
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.equal(result.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(getCodexHosts({ stateDir: fixture.stateDir })[0].threadId, 'doctor-context');
  assert.equal(fs.readdirSync(fixture.stateDir).some(name => /^[a-f0-9]{64}$/.test(name)), false, 'doctor creates no message ledger');
  assert.equal(fixture.inbox.messages.length, 0, 'connectivity probe sends no auth frame or user prompt');
  assert.equal(codex.messages.filter(entry => entry.message.method === 'tools/call').length, 1);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(fixture.token));
  assert.ok(!JSON.stringify(result).includes(fixture.root));
});

test('doctor distinguishes malformed registries and unsupported native schemas safely', windowsOnly, async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { mode: 0o700 });
  fs.writeFileSync(path.join(fixture.stateDir, 'codex-host.json'), '{private malformed registry');
  const registryDir = path.join(fixture.root, 'registry-file');
  fs.writeFileSync(registryDir, 'private registry data');
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    assert.equal(message.method, 'tools/list');
    answer(socket, message.id, { tools: [{ ...messageTool, inputSchema: { properties: { threadId: {} } } }, listTool] });
  } });
  const result = await executeBridgeTool('bridge_doctor', {}, { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir });
  for (const name of ['codex_registry', 'codex_tools', 'codex_context', 'claude_registry', 'claude_inbox']) {
    assert.equal(result.checks.find(check => check.name === name).status, 'fail', name);
  }
  assert.equal(result.ready, false);
  assert.deepEqual(result.diagnosis, { reason: 'state_unavailable',
    next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' });
  assert.doesNotMatch(JSON.stringify(result), /private malformed registry|private registry data/);
  assert.equal(fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json'), 'utf8'), '{private malformed registry');
});

for (const entrypoint of ['claude-desktop', 'cli', 'sdk-cli']) test(`doctor verifies a ${entrypoint} caller without writing state`, windowsOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { entrypoint });
  const result = await executeBridgeTool('bridge_doctor', {}, { env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath,
    CLAUDE_CODE_SESSION_ID: randomUUID() },
    parentPid: process.pid, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe });
  assert.equal(result.application, 'claude');
  assert.equal(result.checks.find(check => check.name === 'caller').status, 'pass');
  assert.equal(result.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(fs.existsSync(fixture.stateDir), false);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('every caller and destination check asks the OS again (FB02)', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { procStart: memoStart });
  const { registryDir, record } = fixture;
  let calls = 0;
  let start = memoStart;
  const probe = async () => { calls++; return { start }; };
  const resolveCaller = () => resolveClaudeCaller({ registryDir, parentPid: record.pid, socketPath: fixture.inbox.pipePath, probe });
  assert.equal((await resolveCaller()).sessionId, record.sessionId);
  assert.equal((await resolveCaller()).sessionId, record.sessionId);
  assert.equal(calls, 2, 'a confirmed caller is proved again on its next call');
  // The PID now belongs to another process: the next call sees it at once.
  start = staleStart;
  await assert.rejects(resolveCaller(), error => error.reason === 'caller_invalid' && /does not match its running process/.test(error.message));
  assert.equal(calls, 3);
  start = memoStart;
  const endpoint = await resolveClaudeSession(record.sessionId, { registryDir, probe });
  assert.equal(calls, 4);
  assert.equal((await sendToClaude({ ...endpoint, message: 'Fixture message', probe })).status, 'written');
  assert.equal(calls, 5, 'the pre-write destination check also asks the OS');
});

test('doctor warns a busy Claude caller to retry but fails a verified mismatch', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { procStart: staleStart });
  let busy = true;
  let calls = 0;
  const processProbe = async () => {
    calls++;
    if (busy) throw Object.assign(new Error('fixture timeout'), { transient: true });
    return { start: memoStart };
  };
  const context = { ...claudeCaller(fixture), processProbe };
  const result = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(result.application, 'claude');
  assert.equal(result.ready, false);
  assert.equal(calls, 3, 'doctor does not repeat the busy caller probe as an inbox check');
  const caller = result.checks.find(check => check.name === 'caller');
  assert.equal(caller.status, 'warning');
  assert.match(caller.detail, /Could not verify this Claude Code conversation in time\. Retry the same call\./);
  assert.deepEqual(result.checks.find(check => check.name === 'claude_inbox'), {
    name: 'claude_inbox', status: 'warning', detail: 'Claude inbox availability could not be verified.',
  });
  assert.deepEqual(result.diagnosis, { reason: 'caller_unverified',
    next_action: 'Run bridge_doctor again from the same conversation when it responds.' });
  assert.deepEqual(result.issues.find(issue => issue.check === 'caller'), { check: 'caller', status: 'warning', reason: 'caller_unverified' });
  busy = false;
  const mismatch = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(mismatch.checks.find(check => check.name === 'caller').status, 'fail');
  assert.equal(mismatch.issues.find(issue => issue.check === 'caller').reason, 'caller_invalid');
  assert.equal(mismatch.diagnosis.reason, 'caller_invalid');
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor reports a changed caller or unavailable identity check before transport findings', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t);
  const context = claudeCaller(fixture);
  const changed = await executeBridgeTool('bridge_doctor', {}, { ...context, callerSessionId: randomUUID() });
  assert.deepEqual(changed.diagnosis, { reason: 'caller_changed',
    next_action: 'Run bridge_doctor from the conversation you intended to use.' });
  const unavailable = await executeBridgeTool('bridge_doctor', {}, { ...context,
    processProbe: async () => { throw new Error('private fixture process inspection error'); } });
  assert.deepEqual(unavailable.diagnosis, { reason: 'identity_check_unavailable',
    next_action: 'Check that the bridge can read the Claude Code process identity on this system.' });
  assert.doesNotMatch(JSON.stringify(unavailable), /private fixture/);
});

test('doctor reaches an older valid context after three removed Codex chats', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    assert.equal(message.params.tool, 'list_threads');
    if (message.params.threadId !== 'retained-live-context') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id,
        error: { code: -32603, message: 'Codex app tool request failed' } }));
      return;
    }
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[]}' }] });
  } });
  for (const threadId of ['retained-live-context', 'removed-a', 'removed-b', 'removed-c']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const saved = fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json'));
  const result = await executeBridgeTool('bridge_doctor', {}, { stateDir: fixture.stateDir,
    registryDir: fixture.registryDir, processProbe: fixture.processProbe, parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath } });
  assert.equal(result.ready, true);
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.equal(result.checks.find(check => check.name === 'codex_context').status, 'pass');
  assert.deepEqual(result.checks.find(check => check.name === 'codex_daemon'), {
    name: 'codex_daemon', status: 'warning', detail: 'Codex terminal support is disabled.',
  });
  assert.deepEqual(fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json')), saved);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor cancellation stops a stalled catalog probe after registering the caller', async t => {
  const fixture = await nativeFixture(t);
  const controller = new AbortController();
  const codex = await mockPipe(t, { framed: true, onMessage() { controller.abort('private cancellation reason'); } });
  await assert.rejects(executeBridgeTool('bridge_doctor', {}, { platform: 'win32', env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent'), signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.doesNotMatch(error.message, /private cancellation reason/);
    return true;
  });
  assert.equal(getCodexHosts({ stateDir: fixture.stateDir })[0].threadId, 'doctor-context');
  assert.equal(codex.messages.length, 1);
});

test('pre-cancelled transports never connect or write', async t => {
  const pipe = await mockPipe(t);
  const controller = new AbortController();
  controller.abort('private reason');
  for (const operation of [
    sendToClaude({ socketPath: pipe.pipePath, token: 'secret', message: 'no send', signal: controller.signal }),
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination', message: 'no send', signal: controller.signal }),
    probeClaudeInbox({ socketPath: pipe.pipePath, signal: controller.signal }),
  ]) {
    await assert.rejects(operation, error => {
      assert.equal(error.name, 'AbortError');
      assert.notEqual(error.deliveryUnknown, true);
      assert.doesNotMatch(error.message, /private reason/);
      return true;
    });
  }
  assert.equal(pipe.connections.length, 0);
});

test('Codex cancellation during catalog discovery sends no mutating request', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage(message) {
    assert.equal(message.method, 'tools/list');
    controller.abort();
  } });
  await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination',
    message: 'no send', signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.notEqual(error.deliveryUnknown, true);
    return true;
  });
  assert.equal(pipe.messages.length, 1);
});

test('Codex cancellation after a mutating transport write reports uncertain delivery and never retries', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
    else controller.abort();
  } });
  await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination',
    message: 'may already be delivered', signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.deliveryUnknown, true);
    assert.match(error.message, /may already have arrived/);
    return true;
  });
  assert.equal(pipe.messages.filter(entry => entry.message.method === 'tools/call').length, 1);
});

test('Claude cancellation after its user frame reports uncertain delivery without exposing credentials', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { onMessage(message) {
    if (message.type === 'user') controller.abort('do not disclose');
  } });
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token: 'fixture secret', message: 'may already be delivered',
    signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.deliveryUnknown, true);
    assert.doesNotMatch(error.message, /fixture secret|do not disclose/);
    return true;
  });
  assert.equal(pipe.messages.filter(entry => entry.message.type === 'user').length, 1);
});

test('cancelled bridge sends retain an uncertain ledger and reject same-ID retry', windowsOnly, async t => {
  const controller = new AbortController();
  const fixture = await claudeFixture(t, message => {
    if (message.type === 'user') controller.abort();
  });
  const context = { env: { CODEX_APP_TOOLS_PIPE_PATH: '\\\\.\\pipe\\fixture-unused-codex' },
    metadata: { 'openai/threadId': 'sender-task' }, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe,
    signal: controller.signal };
  const args = { app: 'claude', target_id: fixture.record.sessionId, message: 'possible delivery', message_id: 'cancelled-send' };
  await assert.rejects(executeBridgeTool('send', args, context), error => {
    assert.equal(error.outcome.delivered, 'unknown'); assert.equal(error.outcome.retry, 'inspect');
    return error.name === 'AbortError' && error.deliveryUnknown;
  });
  const ledger = getSession({ stateDir: fixture.stateDir, threadId: 'sender-task' });
  assert.equal(getMessages(ledger)[0].status, 'uncertain');
  await assert.rejects(executeBridgeTool('send', args, { ...context, signal: undefined }), /uncertain delivery/);
  assert.equal(fixture.inbox.messages.filter(entry => entry.message.type === 'user').length, 1);
});

test('MCP output backpressure after a transport write gives inspection advice and stores no retry instruction', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const input = new PassThrough();
  const write = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const pipe = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    if (message.params.tool === 'list_threads') return answer(socket, message.id, {
      success: true, contentItems: [{ type: 'inputText', text: '{"threads":[]}' }],
    });
    assert.equal(message.params.tool, 'send_message_to_thread');
    write('blocked', 'ping');
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe.pipePath, threadId: 'host' });
  const context = claudeCaller(fixture);
  let active, finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const output = new Writable({ highWaterMark: 1, write(chunk, _, next) {
    const { id, result } = JSON.parse(chunk);
    if (id === 'blocked') {
      active.addEventListener('abort', () => next(), { once: true });
      setImmediate(() => write('more', 'ping'));
      return;
    }
    if (id === 'send') finish(result);
    next();
  } });
  const done = runMcpServer({ input, output, env: { ...context.env, MULTI_AGENT_BRIDGE_LOG: 'off' },
    executor(name, args, { signal }) {
      active = signal;
      return executeBridgeTool(name, args, { ...context, signal });
    } });
  t.after(async () => { input.end(); await done; });
  write('init', 'initialize', { protocolVersion: '2025-11-25' });
  write(undefined, 'notifications/initialized');
  write('send', 'tools/call', { name: 'send', arguments: {
    app: 'codex', target_id: 'target', transport: 'desktop', message_id: 'blocked-send', message: 'possible delivery',
  } });
  const result = await reply;
  const { outcome } = JSON.parse(result.content[1].text);
  assert.equal(outcome.delivered, 'unknown');
  assert.equal(outcome.retry, 'inspect');
  assert.match(result.content[0].text, /list_deliveries/);
  const ledger = getSession({ stateDir: fixture.stateDir, threadId: `claude:${fixture.record.sessionId}` });
  const [record] = getMessages(ledger);
  assert.equal(record.status, 'uncertain');
  for (const text of [record.error, result.content[0].text]) {
    assert.match(text, /reply stream is busy/i);
    assert.doesNotMatch(text, /retry/i);
  }
});

test('pre-cancelled bridge execution does not reserve a message or register its sender', async t => {
  const fixture = await nativeFixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(executeBridgeTool('send', { app: 'claude', target_id: 'unused', message: 'no send' }, {
    env: { CODEX_APP_TOOLS_PIPE_PATH: '\\\\.\\pipe\\fixture-unused-codex' }, metadata: { 'openai/threadId': 'sender-task' },
    stateDir: fixture.stateDir, registryDir: path.join(fixture.root, 'absent'), signal: controller.signal,
  }), { name: 'AbortError' });
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test('catalog cancellation never reports message delivery uncertainty', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage() { controller.abort(); } });
  await assert.rejects(listCodexTools(pipe.pipePath, { signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.notEqual(error.deliveryUnknown, true);
    return true;
  });
});

function claudeCaller(fixture) {
  return { stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe, parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    desktop: { catalogMs: 500, listMs: 400, budgetMs: 5000 } };
}

// A stalled Desktop keeps answering its catalog but never finishes list_threads, while a
// record of a long-gone launch fails instantly and would otherwise be the last error shown.
test('a stalled Desktop is reported as stalled, not hidden behind endpoints of earlier launches', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
  } });
  for (const threadId of ['older-context', 'latest-context']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const earlier = await mockPipe(t);
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: earlier.pipePath, threadId: 'earlier-launch' });
  await earlier.close();
  const context = claudeCaller(fixture);
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context), error => {
    assert.match(error.message, /running but did not answer in time\. Retry the same call\. Also observed: [^.]*1 endpoint is not present\./);
    assert.doesNotMatch(error.message, /ENOENT|Last error|Open a Codex Desktop task|restart/);
    return true;
  });
  // A post-write reply timeout waits cleanly once on the pipe instead of firing a 3x retry storm.
  const calls = () => codex.messages.filter(entry => entry.message.method === 'tools/call').length;
  assert.equal(calls(), 1);
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  const check = name => doctor.checks.find(entry => entry.name === name);
  assert.equal(check('codex_registry').status, 'pass');
  assert.match(check('codex_registry').detail, /2 present, 1 missing, 0 unverified/);
  assert.equal(check('codex_tools').status, 'pass');
  assert.equal(check('codex_context').status, 'warning');
  assert.match(check('codex_context').detail, /did not answer in time; 1 endpoint is not present/);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  assert.equal(calls(), 2);
});

test('bridge_doctor from a Codex Desktop task registers its endpoint, as the recovery advice says', async t => {
  const fixture = await nativeFixture(t);
  const codex = await mockPipe(t, { framed: true });
  const doctor = await executeBridgeTool('bridge_doctor', {}, { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir: path.join(fixture.root, 'absent') });
  assert.deepEqual(doctor.diagnosis, { reason: 'target_unavailable',
    next_action: 'Check the Peer address in /status from a Claude Code conversation you want to reach.' });
  assert.deepEqual(getCodexHosts({ stateDir: fixture.stateDir }).map(host => [host.pipePath, host.threadId]),
    [[codex.pipePath, 'doctor-context']]);
  assert.ok(codex.messages.every(entry => entry.message.method === 'tools/list'), 'registration and diagnostics send no model message');
});

test('only endpoints of earlier launches point to opening Codex Desktop', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const earlier = await mockPipe(t);
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: earlier.pipePath, threadId: 'earlier-launch' });
  await earlier.close();
  const context = claudeCaller(fixture);
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, context),
    /1 Codex Desktop endpoint is not present\. Open a Codex Desktop task with the bridge enabled/);
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  assert.deepEqual(doctor.diagnosis, { reason: 'route_unavailable',
    next_action: 'Run bridge_doctor from an open Codex Desktop task with the bridge enabled to register its endpoint.' });
});

test('doctor diagnoses incompatible Desktop tools only when its caller needs the route', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const app = await mockPipe(t, { framed: true, onMessage(message, socket) {
    assert.equal(message.method, 'tools/list');
    answer(socket, message.id, { tools: [listTool] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: app.pipePath, threadId: 'doctor-context' });
  const outbound = await executeBridgeTool('bridge_doctor', {}, claudeCaller(fixture));
  assert.equal(outbound.ready, false);
  assert.deepEqual(outbound.diagnosis, { reason: 'protocol_incompatible',
    next_action: 'Check that Codex Desktop exposes the bridge’s supported app tools.' });
  const reverse = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, metadata: { 'openai/threadId': 'terminal-doctor' } });
  assert.equal(reverse.ready, false, 'legacy ready checks both sides');
  assert.equal(Object.hasOwn(reverse, 'diagnosis'), false);
  assert.equal(reverse.checks.find(check => check.name === 'codex_context').detail,
    'Codex Desktop: 1 endpoint lacked compatible local tools.');
  assert.equal(fixture.inbox.messages.length, 0);
});

test('legacy doctor readiness stays false without the reverse route, but a one-way sender gets no repair', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const context = { stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe,
    metadata: { 'openai/threadId': 'terminal-doctor' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(doctor.ready, false);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  const codex = doctor.checks.filter(check => check.name.startsWith('codex_'));
  assert.match(codex.find(check => check.name === 'codex_registry').detail, /No Codex Desktop registration/);
  assert.match(codex.find(check => check.name === 'codex_daemon').detail, /terminal support is disabled/);
  assert.doesNotMatch(codex.map(check => check.detail).join(' '), /retry|restart|open|run|install/i);
  const noSsh = await executeBridgeTool('bridge_doctor', {}, { ...context, platform: 'darwin' });
  assert.equal(noSsh.ready, false);
  assert.equal(Object.hasOwn(noSsh, 'diagnosis'), false);
  assert.equal(noSsh.checks.find(check => check.name === 'codex_registry').detail, 'No valid Codex SSH alias is configured on macOS.');
  assert.equal(fixture.inbox.messages.length, 0);
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test('doctor distinguishes an unsupported registered inbox key from a missing address', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const key = path.join(fixture.registryDir, fs.readdirSync(fixture.registryDir).find(name => name.endsWith('.key')));
  fs.writeFileSync(key, JSON.stringify({ ...JSON.parse(fs.readFileSync(key, 'utf8')), peerToken: 'unsupported-fixture' }));
  const report = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    metadata: { 'openai/threadId': 'codex-fixture' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } });
  assert.deepEqual(report.diagnosis, { reason: 'target_unavailable', next_action: 'Update the bridge to a version that supports this Claude Code release.' });
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor does not blame the reverse route when Claude inbox verification is inconclusive', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const doctor = await executeBridgeTool('bridge_doctor', {}, { stateDir: fixture.stateDir, registryDir: fixture.registryDir,
    metadata: { 'openai/threadId': 'terminal-doctor' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    processProbe: async () => { throw Object.assign(new Error('fixture timeout'), { transient: true }); } });
  assert.equal(doctor.ready, false);
  assert.deepEqual(doctor.issues.find(issue => issue.check === 'claude_inbox'),
    { check: 'claude_inbox', status: 'warning', reason: 'target_unverified' });
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('a send reuses the context Desktop accepted earlier even while chat discovery stalls', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  let stalled = false;
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    if (message.params.tool !== 'list_threads') return answer(socket, message.id, { success: true, contentItems: [] });
    if (!stalled) answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText',
      text: JSON.stringify({ threads: [{ id: 'target-task', kind: 'codex', title: 'Target' }] }) }] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'host-context' });
  const context = claudeCaller(fixture);
  const listed = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context);
  assert.deepEqual(listed.conversations.map(chat => chat.id), ['target-task']);
  stalled = true;
  // Diagnosing the stall must not cost the context that sends still work with.
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context), /did not answer in time/);
  assert.equal((await executeBridgeTool('bridge_doctor', {}, context)).checks
    .find(entry => entry.name === 'codex_context').status, 'warning');
  const sent = await executeBridgeTool('send', { app: 'codex', target_id: 'target-task', transport: 'desktop',
    message: 'Arrives while discovery stalls.' }, context);
  assert.equal(sent.delivery.status, 'submitted');
  const calls = codex.messages.filter(entry => entry.message.method === 'tools/call').map(entry => entry.message.params);
  assert.deepEqual(calls.map(call => call.tool), [...Array(3).fill('list_threads'), 'send_message_to_thread']);
  assert.equal(calls.at(-1).threadId, 'host-context');
  assert.equal(codex.messages.filter(entry => entry.message.method === 'tools/list').length, 2,
    'compatible catalog is cached on subsequent list/send and refreshed on bridge_doctor');
});

test('an empty Desktop listing proves its context even when another pipe supplies the chats', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  let stalled = false;
  const desktop = threads => mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    if (message.params.tool !== 'list_threads') return answer(socket, message.id, { success: true, contentItems: [] });
    if (stalled) return socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'stalled' } }));
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads }) }] });
  } });
  const empty = await desktop([]);
  const other = await desktop([{ id: 'listed', kind: 'codex' }]);
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: other.pipePath, threadId: 'other-context' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: empty.pipePath, threadId: 'empty-context' });
  const context = claudeCaller(fixture);
  const list = await executeBridgeTool('list_conversations', { app: 'codex' }, context);
  assert.deepEqual(list.conversations.map(row => row.id), ['listed']);
  await other.close();
  stalled = true;
  const sent = await executeBridgeTool('send', { app: 'codex', target_id: 'target', transport: 'desktop', message: 'explicit' }, context);
  assert.equal(sent.delivery.status, 'submitted');
  const calls = empty.messages.filter(({ message }) => message.method === 'tools/call').map(({ message }) => message.params);
  assert.deepEqual(calls.map(call => call.tool), ['list_threads', 'send_message_to_thread']);
  assert.equal(calls.at(-1).threadId, 'empty-context');
});

test('a Desktop that fails discovery without naming a cause is not reported as a refused saved context (E06)', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Codex app tool request failed' } }));
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'saved-context' });
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, claudeCaller(fixture)), error => {
    assert.match(error.message, /^Codex Desktop unavailable: Codex Desktop failed the discovery request\. Restart Codex Desktop, then retry the same call\./);
    assert.doesNotMatch(error.message, /did not accept the saved task context|app tool request failed/);
    assert.equal(error.reason, 'internal_error');
    return true;
  });
});

test('a wait the budget cut short is reported as unchecked, not as a stalled Desktop', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    // A slow Desktop build refuses the removed context, then answers the valid one only after the
    // budget is spent. Its 1.4 s answer starts after the 200 ms refusal, so the cut never races it.
    if (message.params.threadId === 'removed-context') setTimeout(() => answer(socket, message.id, { success: false, contentItems: [] }), 200);
    else setTimeout(() => answer(socket, message.id, { success: true,
      contentItems: [{ type: 'inputText', text: '{"threads":[]}' }] }), 1400);
  } });
  for (const threadId of ['valid-context', 'removed-context']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const doctor = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    desktop: { catalogMs: 1000, listMs: 1450, budgetMs: 1500 } });
  const check = doctor.checks.find(entry => entry.name === 'codex_context');
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /^Codex Desktop: 1 saved endpoint record could not be checked within 1\.5 s; 1 discovery request failed\.$/);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
});

test('CA04: a Desktop without host-pinned sends can still return local discovery with an issue', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [listTool] });
    assert.equal(message.params.tool, 'list_threads');
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"local-id","kind":"codex"}]}' }] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'saved' });
  const context = claudeCaller(fixture), result = await executeBridgeTool('list_conversations', { app: 'codex' }, context);
  assert.deepEqual(result.conversations.map(row => row.id), ['local-id']);
  assert.ok(result.issues.some(issue => issue.source === 'desktop' && issue.reason === 'protocol_incompatible'));
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: 'local-id', transport: 'desktop', message: 'fixture' }, context), { reason: 'protocol_incompatible' });
});

test('bridge_panel({}) coalesces concurrent live catalog scans per owner and aborts upstream only when all waiters abort', async t => {
  const fixture = await nativeFixture(t);
  const owner = `codex-coalesce-${randomUUID()}`;
  const otherOwner = `codex-other-${randomUUID()}`;
  const claudeConfigDir = path.join(fixture.root, 'claude-config');
  const registryDir = path.join(fixture.root, 'registry');
  fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  let agListCalls = 0;
  let lastUpstreamSignal = null;
  let releaseScan = null;
  let scanStarted = null;
  const waitScanStarted = () => new Promise(resolve => { scanStarted = resolve; });

  const antigravity = {
    async list({ signal }) {
      agListCalls++;
      lastUpstreamSignal = signal;
      const gate = new Promise((resolve, reject) => {
        releaseScan = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
      scanStarted?.();
      scanStarted = null;
      await gate;
      return {
        conversations: [{ conversation_id: 'ag-coalesced-1', title: 'Shared Scan', status: 'idle', updated_at: '2026-12-11T10:00:00Z' }],
        warnings: [],
      };
    },
  };

  const baseContext = threadId => ({
    stateDir: fixture.stateDir,
    registryDir,
    metadata: { 'x-codex-turn-metadata': { thread_id: threadId } },
    env: {
      CODEX_APP_TOOLS_PIPE_PATH: process.platform === 'win32' ? `\\\\.\\pipe\\unused-${randomUUID()}` : `/tmp/unused-${randomUUID().slice(0, 12)}.sock`,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
    antigravity,
  });

  const nextTick = () => new Promise(resolve => setImmediate(resolve));

  // 1. Two concurrent bridge_panel({}) calls for the same owner execute only one live scan.
  const started1 = waitScanStarted();
  const p1 = executeBridgeTool('bridge_panel', {}, baseContext(owner));
  await started1;
  const p2 = executeBridgeTool('bridge_panel', {}, baseContext(owner));
  await nextTick();
  assert.equal(agListCalls, 1, 'concurrent bridge_panel({}) calls must coalesce into one upstream scan');
  releaseScan();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(agListCalls, 1);
  assert.equal(r1.sessions.length, 1);
  assert.equal(r2.sessions.length, 1);
  assert.equal(r1.sessions[0].session_id, 'ag-coalesced-1');
  assert.equal(r2.sessions[0].session_id, 'ag-coalesced-1');
  r1.sessions.push({ session_id: 'mutated' });
  assert.equal(r2.sessions.length, 1, 'coalesced waiters receive isolated copies');

  // 2. First waiter aborting leaves upstream scan alive for the second waiter.
  const c1 = new AbortController();
  const c2 = new AbortController();
  const started2 = waitScanStarted();
  const a1 = executeBridgeTool('bridge_panel', {}, { ...baseContext(owner), signal: c1.signal });
  await started2;
  const a2 = executeBridgeTool('bridge_panel', {}, { ...baseContext(owner), signal: c2.signal });
  await nextTick();
  assert.equal(agListCalls, 2);
  c1.abort();
  await assert.rejects(a1, { name: 'AbortError' });
  assert.equal(lastUpstreamSignal.aborted, false, 'upstream scan must stay alive while another waiter remains');
  releaseScan();
  const rAlive = await a2;
  assert.equal(rAlive.sessions[0].session_id, 'ag-coalesced-1');

  // 3. Aborting ALL waiters aborts the shared upstream signal.
  const c3 = new AbortController();
  const c4 = new AbortController();
  const started3 = waitScanStarted();
  const b1 = executeBridgeTool('bridge_panel', {}, { ...baseContext(owner), signal: c3.signal });
  await started3;
  const b2 = executeBridgeTool('bridge_panel', {}, { ...baseContext(owner), signal: c4.signal });
  await nextTick();
  assert.equal(agListCalls, 3);
  c3.abort();
  assert.equal(lastUpstreamSignal.aborted, false);
  c4.abort();
  assert.equal(lastUpstreamSignal.aborted, true, 'upstream scan must abort once all waiters abort');
  await assert.rejects(b1, { name: 'AbortError' });
  await assert.rejects(b2, { name: 'AbortError' });

  // 4. Different owners run separate scans without coalescing.
  const started4 = waitScanStarted();
  const o1 = executeBridgeTool('bridge_panel', {}, baseContext(owner));
  await started4;
  const releaseO1 = releaseScan;
  const started5 = waitScanStarted();
  const o2 = executeBridgeTool('bridge_panel', {}, baseContext(otherOwner));
  await started5;
  const releaseO2 = releaseScan;
  assert.equal(agListCalls, 5);
  releaseO1();
  releaseO2();
  await Promise.all([o1, o2]);
});

test('bridge_doctor recent_diagnostics is omitted when clean/missing and redacted when errors exist', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const baseContext = {
    stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent-registry'),
    metadata: { 'openai/threadId': 'doctor-diag-thread' },
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Isolate the recent-event filter from the separate slow-call recorder.
  // A Windows ACL probe can legitimately take several seconds on a busy host.
  const doctor = () => runWithDiagContext({
    stateDir: fixture.stateDir, env: baseContext.env, comp: 'service', op: 'bridge_doctor',
    slowCallMs: Infinity, slowPhaseMs: Infinity,
  }, () => executeBridgeTool('bridge_doctor', {}, baseContext));
  // 1. Missing stateDir: recent_diagnostics omitted and stateDir is NOT created.
  const missingDoctor = await doctor();
  assert.equal(Object.hasOwn(missingDoctor, 'recent_diagnostics'), false);
  assert.equal(fs.existsSync(fixture.stateDir), false, 'bridge_doctor must never create a missing stateDir');

  // 2. Existing clean stateDir: recent_diagnostics omitted and diagnostics/ is NOT created.
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const cleanDoctor = await doctor();
  assert.equal(Object.hasOwn(cleanDoctor, 'recent_diagnostics'), false);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'clean bridge_doctor writes 0 diagnostic bytes');

  // 3. Write a bridge_doctor event (must be excluded) plus a failed send event with stripped fields.
  diagEvent({
    comp: 'service', lvl: 'error', op: 'bridge_doctor', phase: 'doctor_check', ok: false, reason: 'internal_error',
  }, { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' } });
  diagEvent({
    comp: 'service',
    lvl: 'error',
    op: 'send',
    phase: 'dispatch',
    app: 'antigravity',
    from: 'codex',
    ok: false,
    ms: 4100,
    reason: 'target_unavailable',
    delivered: false,
    retry: 'after_fix',
    host_pid: 9999,
    target_ref: '0123456789ab',
    msg_ref: 'fedcba987654',
    // Forbidden fields must be dropped by allowlist sanitizer
    message: 'TOP_SECRET_BODY',
    cwd: fixture.root,
  }, { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' } });

  const afterFailure = await doctor();
  assert.equal(afterFailure.ready, cleanDoctor.ready);
  assert.deepEqual(afterFailure.checks, cleanDoctor.checks);
  assert.deepEqual(afterFailure.issues, cleanDoctor.issues);
  assert.deepEqual(afterFailure.diagnosis, cleanDoctor.diagnosis);
  assert.equal(Array.isArray(afterFailure.recent_diagnostics), true);
  assert.equal(afterFailure.recent_diagnostics.length, 1, 'bridge_doctor events must be excluded');
  const item = afterFailure.recent_diagnostics[0];
  assert.equal(item.op, 'send');
  assert.equal(item.reason, 'target_unavailable');
  for (const stripped of ['pid', 'host_pid', 'target_ref', 'msg_ref', 'v', 'log_path']) {
    assert.equal(Object.hasOwn(item, stripped), false, `recent_diagnostics must omit ${stripped}`);
  }
  const serialized = JSON.stringify(afterFailure.recent_diagnostics);
  assert.equal(serialized.includes(fixture.root), false, 'recent_diagnostics must contain no filesystem paths');
  assert.equal(serialized.includes('TOP_SECRET_BODY'), false);
});

test('state-lock emits diagnostics only on >=500ms contention, state_busy, LOCK_RECOVERY_INTERRUPTED, or stale takeover', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const diagEnv = { MULTI_AGENT_BRIDGE_LOG: 'warn' };

  // 1. Fast uncontended lock: 0 bytes written.
  await runWithDiagContext({ stateDir: fixture.stateDir, env: diagEnv, comp: 'service', op: 'send' }, () =>
    withStateLockAsync(fixture.stateDir, async () => 'ok'));
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'uncontended lock writes 0 bytes');

  // 2. Stale-lock takeover emits warn event.
  fs.writeFileSync(path.join(fixture.stateDir, 'state.lock'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-owner', createdAt: 1 }));
  await runWithDiagContext({ stateDir: fixture.stateDir, env: diagEnv, comp: 'service', op: 'send' }, () =>
    withStateLockAsync(fixture.stateDir, async () => 'reclaimed'));

  // 3. state_busy emits error event.
  fs.writeFileSync(path.join(fixture.stateDir, 'state.lock'), JSON.stringify({ pid: process.pid, token: 'held-owner', createdAt: Date.now() }));
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: diagEnv, comp: 'service', op: 'send' }, () =>
      withStateLockAsync(fixture.stateDir, async () => {}, { waitMs: 30 })),
    { reason: 'state_busy' },
  );
  fs.unlinkSync(path.join(fixture.stateDir, 'state.lock'));

  // 4. LOCK_RECOVERY_INTERRUPTED emits error event.
  fs.writeFileSync(path.join(fixture.stateDir, 'state.lock'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-owner', createdAt: 1 }));
  fs.writeFileSync(path.join(fixture.stateDir, 'state.lock.recovery'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-guard', createdAt: 1 }));
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: diagEnv, comp: 'service', op: 'send' }, () =>
      withStateLockAsync(fixture.stateDir, async () => {})),
    { code: 'LOCK_RECOVERY_INTERRUPTED' },
  );
  fs.unlinkSync(path.join(fixture.stateDir, 'state.lock'));
  fs.unlinkSync(path.join(fixture.stateDir, 'state.lock.recovery'));

  // 5. Contention >= 500ms (simulated via monotonic clock) emits warn event.
  const lockPath = path.join(fixture.stateDir, 'state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'brief-holder', createdAt: Date.now() }));
  let clock = 1000;
  let checks = 0;
  await runWithDiagContext({ stateDir: fixture.stateDir, env: diagEnv, comp: 'service', op: 'send' }, () =>
    withStateLockAsync(fixture.stateDir, async () => 'acquired', {
      waitMs: 5000,
      now() {
        checks++;
        if (checks === 5 && fs.existsSync(lockPath)) {
          clock += 600;
          fs.unlinkSync(lockPath);
        }
        return clock;
      },
    }));

  const events = readDiagnosticEvents({ stateDir: fixture.stateDir }).filter(ev => ev.comp === 'store' && ev.phase === 'lock');
  const details = events.map(ev => ev.detail);
  assert.ok(details.includes('stale_lock_takeover'), `expected stale_lock_takeover in ${JSON.stringify(details)}`);
  assert.ok(details.includes('lock_busy'), `expected lock_busy in ${JSON.stringify(details)}`);
  assert.ok(details.includes('lock_recovery_interrupted'), `expected lock_recovery_interrupted in ${JSON.stringify(details)}`);
  assert.ok(details.includes('lock_contended'), `expected lock_contended in ${JSON.stringify(details)}`);
  assert.equal(events.find(ev => ev.detail === 'lock_recovery_interrupted')?.err_code, 'LOCK_RECOVERY_INTERRUPTED');
  assert.equal(events.find(ev => ev.detail === 'lock_busy')?.reason, 'state_busy');
});

test('antigravity-caller hook emits fail-open diagnostic only when stateDir exists and NODE_DEBUG is safe while preserving stdout contract', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const runHook = async ({ payload, argv = [], env }) => {
    const stdin = new PassThrough();
    let out = '';
    const stdout = new Writable({ write(chunk, _enc, cb) { out += chunk.toString('utf8'); cb(); } });
    stdin.end(payload);
    await runAntigravityCallerHook({ stdin, stdout, env, argv });
    return out;
  };

  // 1. Missing stateDir + malformed JSON: fails open with empty stdout (PreToolUse) and NEVER creates stateDir.
  const outMissing = await runHook({
    payload: '{bad json',
    argv: ['--event=PreToolUse'],
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  });
  assert.equal(outMissing, '');
  assert.equal(fs.existsSync(fixture.stateDir), false);

  // 2. Existing stateDir + unsafe NODE_DEBUG: preserves stdout and writes 0 diagnostic bytes.
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const outUnsafe = await runHook({
    payload: '{bad json',
    argv: [],
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir, NODE_DEBUG: 'http' },
  });
  assert.equal(outUnsafe, '{}\n');
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false);

  // 3. Existing stateDir + safe env + hook failure: emits single ag_hook error event while preserving exact stdout.
  const outPtu = await runHook({
    payload: '{bad json',
    argv: ['--event=PreToolUse'],
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  });
  assert.equal(outPtu, '');
  const outSession = await runHook({
    payload: '{still bad',
    argv: [],
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  });
  assert.equal(outSession, '{}\n');

  const hookEvents = readDiagnosticEvents({ stateDir: fixture.stateDir }).filter(ev => ev.comp === 'ag_hook');
  assert.equal(hookEvents.length, 2);
  assert.equal(hookEvents[0].op, 'hook');
  assert.equal(hookEvents[0].phase, 'record');
  assert.equal(hookEvents[0].ok, false);
  assert.equal(hookEvents[0].detail, 'json_parse');
});

test('Codex optional daemon unavailable and thread_not_found probes write 0 diagnostic files', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  const desktopSent = [];
  const desktop = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        answer(socket, message.id, { tools: [listTool, messageTool] });
      } else if (message.method === 'tools/call' && message.params.tool === 'list_threads') {
        answer(socket, message.id, {
          success: true,
          contentItems: [{
            type: 'inputText',
            text: JSON.stringify({
              threads: [{ id: 'desk-chat-1', kind: 'codex', title: 'Desktop Chat', status: 'idle', cwd: fixture.cwd, hostId: 'local' }],
            }),
          }],
        });
      } else if (message.method === 'tools/call' && message.params.tool === 'send_message_to_thread') {
        desktopSent.push(message.params.arguments);
        answer(socket, message.id, { success: true, contentItems: [] });
      }
    },
  });
  await publishCodexHost({ stateDir: fixture.stateDir, pipePath: desktop.pipePath, threadId: 'desk-chat-1' });

  const claudeCtx = {
    stateDir: fixture.stateDir,
    registryDir: fixture.registryDir,
    parentPid: fixture.record.pid,
    processProbe: fixture.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. Healthy Desktop-only list_conversations & send with MULTI_AGENT_BRIDGE_DAEMON=off write 0 diagnostic files.
  const listed = await executeBridgeTool('list_conversations', { app: 'codex' }, claudeCtx);
  assert.equal(listed.conversations.length, 1);
  assert.equal(listed.conversations[0].id, 'desk-chat-1');
  const sent1 = await executeBridgeTool('send', {
    app: 'codex',
    target_id: 'desk-chat-1',
    message: 'hello desktop only',
    message_id: 'msg-desk-only-1',
  }, claudeCtx);
  assert.equal(sent1.delivery.status, 'submitted');
  assert.equal(desktopSent.length, 1);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'healthy Desktop-only list_conversations/send with DAEMON=off must write 0 diagnostic files');

  // 2. Healthy auto send against a live daemon returning thread not found falls through to Desktop with 0 diagnostic files.
  const liveDaemon = await fakeDaemon(t, { threads: [] });
  const sent2 = await executeBridgeTool('send', {
    app: 'codex',
    target_id: 'desk-chat-1',
    message: 'hello desktop via auto after daemon miss',
    message_id: 'msg-desk-only-2',
  }, {
    ...claudeCtx,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath },
    daemon: liveDaemon.daemon,
  });
  assert.equal(sent2.delivery.status, 'submitted');
  assert.equal(desktopSent.length, 2);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'expected daemon thread_not_found fallback must write 0 diagnostic files');
});

test('real non-optional Codex daemon and Desktop failures log explicit reasons, never internal_error', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const errStateDir = path.join(fixture.root, 'codex-errors-state');
  fs.mkdirSync(errStateDir, { recursive: true, mode: 0o700 });
  const diagEnv = { MULTI_AGENT_BRIDGE_LOG: 'warn' };

  await assert.rejects(
    runWithDiagContext({ stateDir: errStateDir, env: diagEnv, comp: 'service', op: 'send', app: 'codex' }, () =>
      openDaemon({ env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, optional: false })),
  );
  const hangDaemon = await fakeDaemon(t, { silent: 'initialize' });
  await assert.rejects(
    runWithDiagContext({ stateDir: errStateDir, env: diagEnv, comp: 'service', op: 'send', app: 'codex' }, async () => {
      const conn = await openDaemon({ ...hangDaemon.daemon, timeoutMs: 300, optional: false });
      conn.close();
    }),
    { code: 'DAEMON_TIMEOUT' },
  );
  const missingPipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\missing-codex-${randomUUID()}`
    : path.join('/tmp', `mb-${randomUUID().slice(0, 8)}.sock`);
  await assert.rejects(
    runWithDiagContext({ stateDir: errStateDir, env: diagEnv, comp: 'service', op: 'list_conversations', app: 'codex' }, () =>
      listCodexTools(missingPipe, { timeoutMs: 500 })),
    { code: 'ENDPOINT_GONE' },
  );
  const stalledDesktop = await mockPipe(t, { framed: true, onMessage() { /* intentionally silent */ } });
  await assert.rejects(
    runWithDiagContext({ stateDir: errStateDir, env: diagEnv, comp: 'service', op: 'list_conversations', app: 'codex' }, () =>
      listCodexTools(stalledDesktop.pipePath, { timeoutMs: 120 })),
    { code: 'DESKTOP_TIMEOUT' },
  );

  const codexEvents = readDiagnosticEvents({ stateDir: errStateDir, limit: 100 }).filter(ev => ev.comp === 'codex');
  assert.equal(codexEvents.find(ev => ev.detail === 'daemon_disabled')?.reason, 'route_unavailable');
  assert.equal(codexEvents.find(ev => ev.detail === 'daemon_open_timeout')?.reason, 'route_unverified');
  assert.equal(codexEvents.find(ev => ev.detail === 'desktop_endpoint_gone')?.reason, 'route_unavailable');
  assert.equal(codexEvents.find(ev => ev.detail === 'desktop_reply_timeout' || ev.detail === 'desktop_connect_timeout')?.reason, 'route_unverified');
  assert.equal(codexEvents.some(ev => ev.reason === 'internal_error'), false, `real Codex failures must never log internal_error: ${JSON.stringify(codexEvents)}`);
});

test('v2.1.1: Desktop pipe ATTEMPT_TIMEOUT/BRIDGE_DEADLINE classification, pre-write close reason, and deduplicated sendErrorText', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const stateDir = path.join(fixture.root, 'v211-desktop-diag');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const diagEnv = { MULTI_AGENT_BRIDGE_LOG: 'warn' };

  // 1. inquire ATTEMPT_TIMEOUT racing desktop timer logs DESKTOP_TIMEOUT (route_unverified), NEVER ABORT_ERR (cancelled)!
  const stalledDesktop = await mockPipe(t, { framed: true, onMessage() { /* intentionally silent */ } });
  await assert.rejects(
    runWithDiagContext({ stateDir, env: diagEnv, comp: 'service', op: 'list_conversations', app: 'codex' }, () =>
      inquire(attempt => listCodexTools(stalledDesktop.pipePath, { signal: attempt.signal, timeoutMs: attempt.timeoutMs }), { attempts: 1, attemptMs: 120 })),
  );

  // 2. Call deadline logs BRIDGE_DEADLINE (deadline), NEVER ABORT_ERR!
  const deadlineCall = startCall({ deadlineMs: 120 });
  t.after(() => deadlineCall.dispose());
  await assert.rejects(
    runWithDiagContext({ stateDir, env: diagEnv, comp: 'service', op: 'list_conversations', app: 'codex' }, () =>
      listCodexTools(stalledDesktop.pipePath, { signal: deadlineCall.signal, timeoutMs: 5_000 })),
    { code: 'BRIDGE_DEADLINE' },
  );

  // 3. Pre-write early close carries explicit reason: 'route_unavailable' (not untagged internal_error).
  const dropDesktop = await mockPipe(t, { framed: true, onMessage(_msg, socket) { socket.destroy(); } });
  await assert.rejects(
    listCodexTools(dropDesktop.pipePath, { timeoutMs: 2_000 }),
    error => error.reason === 'route_unavailable',
  );

  const pipeEvents = readDiagnosticEvents({ stateDir, limit: 100 }).filter(ev => ev.comp === 'codex' && ev.phase === 'pipe_rpc');
  assert.ok(pipeEvents.some(ev => ev.err_code === 'DESKTOP_TIMEOUT' && ev.reason === 'route_unverified'), `expected DESKTOP_TIMEOUT span; saw ${JSON.stringify(pipeEvents)}`);
  assert.ok(pipeEvents.some(ev => ev.err_code === 'BRIDGE_DEADLINE' && ev.reason === 'deadline'), `expected BRIDGE_DEADLINE span; saw ${JSON.stringify(pipeEvents)}`);
  assert.equal(pipeEvents.some(ev => ev.reason === 'cancelled' || ev.err_code === 'ABORT_ERR'), false, `timeouts must never log cancelled/ABORT_ERR; saw ${JSON.stringify(pipeEvents)}`);

  // 4. sendErrorText does not duplicate "The message may already have arrived." when markDeliveryUnknown already appended it.
  const deduped = sendErrorText(
    'Codex Desktop did not answer before the local request timeout. The message may already have arrived.',
    { delivered: 'unknown', retry: 'inspect', reason: 'delivery_unconfirmed' },
  );
  assert.equal(deduped.match(/may (?:already )?have arrived/gi)?.length, 1, `unexpected duplication: ${deduped}`);
  assert.match(deduped, /Check the receiving conversation and list_deliveries before sending again\.$/);

  const withoutPrefix = sendErrorText(
    'Antigravity host did not confirm delivery in time.',
    { delivered: 'unknown', retry: 'inspect', reason: 'delivery_unconfirmed' },
  );
  assert.equal(withoutPrefix.match(/may (?:already )?have arrived/gi)?.length, 1);
  assert.match(withoutPrefix, /The message may have arrived; check the receiving conversation and list_deliveries before sending again\.$/);
});

test('Codex Desktop slow reply succeeds on attempt 1 with 0 duplicate retries, and post-write reply timeout fails after 1 attempt', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  // 1. Slow reply exceeding connectMs (250 ms) but within catalogMs/listMs succeeds on attempt 1 with 0 duplicate retries.
  const slowCodex = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      const delayMs = message.method === 'tools/list' ? 350 : 380;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (socket.destroyed) return;
        if (message.method === 'tools/list') {
          answer(socket, message.id, { tools: [messageTool, listTool] });
        } else {
          answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'slow-ok-chat', kind: 'codex', title: 'Slow OK' }] }) }],
          });
        }
      }, delayMs);
      timers.add(timer);
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: slowCodex.pipePath, threadId: 'slow-ctx' });
  const slowCtx = {
    ...claudeCaller(fixture),
    desktop: { connectMs: 250, catalogMs: 2_000, listMs: 2_000, budgetMs: 5_000 },
  };
  const listed = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, slowCtx);
  assert.deepEqual(listed.conversations.map(c => c.id), ['slow-ok-chat']);
  assert.equal(slowCodex.messages.filter(m => m.message.method === 'tools/list').length, 1);
  assert.equal(slowCodex.messages.filter(m => m.message.method === 'tools/call').length, 1);

  // 2. When reply DOES exceed listMs cap after writing (wrote: true), fail after exactly 1 attempt (no 3x retry storm).
  const fixture2 = await claudeFixture(t);
  const stallCodex = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
      // list_threads intentionally never replies
    },
  });
  publishCodexHost({ stateDir: fixture2.stateDir, pipePath: stallCodex.pipePath, threadId: 'stall-ctx' });
  const stallCtx = {
    ...claudeCaller(fixture2),
    desktop: { connectMs: 250, catalogMs: 1_500, listMs: 300, budgetMs: 2_500 },
  };
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, stallCtx),
    err => err.reason === 'route_unverified' && /Phase: list_threads reply timeout/.test(err.message),
  );
  assert.equal(stallCodex.messages.filter(m => m.message.method === 'tools/call').length, 1, 'post-write reply timeout must not fire duplicate retries');
});

test('Codex Desktop compatible-only catalog cache skips on list/send, refreshes on doctor, never caches incompatible catalogs, and evicts on close/ENDPOINT_GONE/protocol_incompatible', windowsOnly, async t => {
  // 1. Compatible catalog cached per canonical pipePath: list -> list -> send skip tools/list; doctor refreshes; next list uses refreshed cache.
  {
    const fixture = await claudeFixture(t);
    const codex = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (message.params.tool === 'list_threads') {
          return answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'cache-chat', kind: 'codex', title: 'Cached' }] }) }],
          });
        }
        answer(socket, message.id, { success: true, contentItems: [] });
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'cache-ctx' });
    const ctx = claudeCaller(fixture);
    const toolListCount = () => codex.messages.filter(m => m.message.method === 'tools/list').length;

    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(toolListCount(), 1);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(toolListCount(), 1, 'second list_conversations must reuse cached compatible catalog');
    await executeBridgeTool('send', { app: 'codex', target_id: 'cache-chat', transport: 'desktop', message: 'cached send', message_id: 'cache-send-1' }, ctx);
    assert.equal(toolListCount(), 1, 'send must reuse cached compatible catalog');
    await executeBridgeTool('bridge_doctor', {}, ctx);
    assert.equal(toolListCount(), 2, 'bridge_doctor must bypass and refresh catalog cache');
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(toolListCount(), 2, 'post-doctor list_conversations must reuse refreshed catalog');
  }

  // 2. Incompatible catalog ([listTool] only) is NEVER cached.
  {
    const fixture = await claudeFixture(t);
    const incompat = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [listTool] });
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'incompat-chat', kind: 'codex' }] }) }],
        });
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: incompat.pipePath, threadId: 'incompat-ctx' });
    const ctx = claudeCaller(fixture);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(incompat.messages.filter(m => m.message.method === 'tools/list').length, 2, 'incompatible catalog must never be cached');
  }

  // 3. Eviction on protocol_incompatible and socket close.
  for (const mode of ['protocol_incompatible', 'socket_close']) {
    const fixture = await claudeFixture(t);
    let injectFault = false;
    const codex = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (injectFault) {
          if (mode === 'protocol_incompatible') answer(socket, message.id, { malformed: true });
          else socket.destroy();
          return;
        }
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: `evict-${mode}`, kind: 'codex' }] }) }],
        });
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'evict-ctx' });
    const ctx = claudeCaller(fixture);
    const toolListCount = () => codex.messages.filter(m => m.message.method === 'tools/list').length;

    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(toolListCount(), 1, `${mode}: initial warm`);
    injectFault = true;
    await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx));
    injectFault = false;
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(toolListCount(), 2, `${mode}: must evict cached catalog and re-fetch tools/list`);
  }

  // 4. Eviction on ENDPOINT_GONE (pipe disappears, then same pipe path re-binds).
  {
    const fixture = await claudeFixture(t);
    const first = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'gone-chat-1', kind: 'codex' }] }) }],
        });
      },
    });
    const reusedPath = first.pipePath;
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: reusedPath, threadId: 'gone-ctx' });
    const ctx = claudeCaller(fixture);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(first.messages.filter(m => m.message.method === 'tools/list').length, 1);

    await first.close();
    await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx), { reason: 'route_unavailable' });

    // Re-bind a new server on the exact same named pipe path -> proves catalog cache was evicted on ENDPOINT_GONE!
    let reboundToolsListCalls = 0;
    const reboundSockets = new Set();
    const rebound = net.createServer(socket => {
      reboundSockets.add(socket);
      socket.on('close', () => reboundSockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const len = pending.readUInt32LE(0);
          if (pending.length < len + 4) return;
          const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
          pending = pending.subarray(len + 4);
          if (msg.method === 'tools/list') {
            reboundToolsListCalls++;
            answer(socket, msg.id, { tools: [messageTool, listTool] });
          } else {
            answer(socket, msg.id, {
              success: true,
              contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'gone-chat-2', kind: 'codex' }] }) }],
            });
          }
        }
      });
    });
    await new Promise(resolve => rebound.listen(reusedPath, resolve));
    t.after(async () => {
      for (const s of reboundSockets) s.destroy();
      await new Promise(resolve => rebound.close(resolve));
    });

    const listedAfterRebind = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.deepEqual(listedAfterRebind.conversations.map(c => c.id), ['gone-chat-2']);
    assert.equal(reboundToolsListCalls, 1, 'ENDPOINT_GONE must evict cached catalog so rebound pipe re-fetches tools/list');
  }
});

test('Dead pipe + live pipe (livePipes.size === 1) probes list_threads with limit: 1 on cold send and 0 probes on warm send', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const listLimits = [];
  const live = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      if (message.params.tool === 'list_threads') {
        listLimits.push(message.params.arguments?.limit);
        return answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'target-live', kind: 'codex', title: 'Live' }] }) }],
        });
      }
      answer(socket, message.id, { success: true, contentItems: [] });
    },
  });
  const dead = await mockPipe(t);
  // Publish both while alive so codex-host.json retains both records, then close the dead pipe.
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: live.pipePath, threadId: 'live-ctx' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: dead.pipePath, threadId: 'dead-ctx' });
  await dead.close();

  const ctx = claudeCaller(fixture);
  // 1. Cold send: livePipes.size === 1 -> probes list_threads with limit: 1 (NOT 50) and delivers send_message_to_thread.
  const cold = await executeBridgeTool('send', {
    app: 'codex',
    target_id: 'target-live',
    transport: 'desktop',
    message: 'Cold send with dead + live pipe',
    message_id: 'dead-live-cold-1',
  }, ctx);
  assert.equal(cold.delivery.status, 'submitted');
  assert.deepEqual(listLimits, [1], 'cold send with 1 live pipe must probe list_threads with limit: 1, not 50');
  assert.equal(live.messages.filter(m => m.message.method === 'tools/list').length, 1);
  assert.equal(live.messages.filter(m => m.message.params?.tool === 'send_message_to_thread').length, 1);

  // 2. Warm send (acceptedContexts + cached catalog): reaches send_message_to_thread with 0 tools/list and 0 list_threads!
  const warm = await executeBridgeTool('send', {
    app: 'codex',
    target_id: 'target-live',
    transport: 'desktop',
    message: 'Warm send reusing acceptedContext + cached catalog',
    message_id: 'dead-live-warm-2',
  }, ctx);
  assert.equal(warm.delivery.status, 'submitted');
  assert.equal(live.messages.filter(m => m.message.method === 'tools/list').length, 1, 'warm send must make 0 additional tools/list calls');
  assert.equal(live.messages.filter(m => m.message.params?.tool === 'list_threads').length, 1, 'warm send must make 0 additional list_threads calls');
  assert.equal(live.messages.filter(m => m.message.params?.tool === 'send_message_to_thread').length, 2);
});

test('Codex Desktop -32000 handler stall surfaces specific factual diagnostics in list_conversations and bridge_doctor with zero repair verbs or leaks', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const rawUpstream = `RAW_UPSTREAM_STALL_${randomUUID()} C:\\Users\\secret\\private\\path`;
  const codex = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      socket.write(encodeFrame({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: rawUpstream },
      }));
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'stall-32000-ctx' });
  const ctx = claudeCaller(fixture);

  // 1. list_conversations surfaces specific -32000 handler-stall diagnostic with zero raw upstream leaks.
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx),
    err => {
      assert.equal(err.reason, 'internal_error');
      assert.match(err.message, /RPC error -32000/);
      assert.match(err.message, /Codex Desktop app-tools handler stalled/);
      assert.doesNotMatch(err.message, /did not accept the saved task context|app tool request failed|Last error|ENOENT/);
      assert.equal(err.message.includes(rawUpstream), false);
      assert.equal(err.message.includes('C:\\Users\\secret'), false);
      assert.equal(err.message.includes(fixture.root), false);
      return true;
    },
  );

  // 2. bridge_doctor surfaces factual -32000 handler-stall detail with zero repair verbs, forbidden phrases, or leaked paths.
  const doctor = await executeBridgeTool('bridge_doctor', {}, ctx);
  const contextCheck = doctor.checks.find(c => c.name === 'codex_context');
  assert.equal(contextCheck.status, 'fail');
  assert.match(contextCheck.detail, /RPC error -32000/);
  assert.match(contextCheck.detail, /Codex Desktop app-tools handler stalled/);
  assert.doesNotMatch(contextCheck.detail, /\b(?:retry|restart|relaunch|open|run|install|start|stop|enable|check)\b/i,
    `doctor check.detail must contain zero repair verbs: ${contextCheck.detail}`);
  assert.doesNotMatch(contextCheck.detail, /did not accept the saved task context|app tool request failed|Last error|ENOENT/);
  const serializedDoctor = JSON.stringify(doctor);
  for (const secret of [rawUpstream, 'C:\\Users\\secret', fixture.root, codex.pipePath]) {
    assert.equal(serializedDoctor.includes(secret), false, `bridge_doctor must not leak ${secret}`);
  }

  // 3. Diagnostic JSONL records desktop_rpc_handler_stalled and rpc_code: -32000.
  const events = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 });
  assert.ok(events.some(ev => ev.comp === 'codex' && ev.detail === 'desktop_rpc_handler_stalled' && ev.rpc_code === -32000));
});

test('Codex Desktop fallback context clears prior pipe-local errors so list_conversations emits zero incomplete-list warnings', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      if (message.params.threadId === 'removed-newest-ctx') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Codex app tool request failed' } }));
        return;
      }
      answer(socket, message.id, {
        success: true,
        contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'recovered-chat', kind: 'codex', title: 'Recovered' }] }) }],
      });
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'valid-older-ctx' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'removed-newest-ctx' });

  const listed = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, claudeCaller(fixture));
  assert.deepEqual(listed.conversations.map(c => c.id), ['recovered-chat']);
  assert.deepEqual(
    listed.warnings.filter(w => /Desktop|incomplete/i.test(w)),
    [],
    'fallback context success on the same pipe must clear pipe-local errors (zero Desktop incomplete-list warnings)',
  );
  assert.equal((listed.issues ?? []).some(issue => issue.source === 'desktop'), false);

  // Also verify with a live daemon so total warnings array is completely empty [].
  const liveDaemon = await fakeDaemon(t, { threads: [] });
  const listedClean = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, {
    ...claudeCaller(fixture),
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath },
    daemon: liveDaemon.daemon,
  });
  assert.deepEqual(listedClean.conversations.map(c => c.id), ['recovered-chat']);
  assert.deepEqual(listedClean.warnings, []);
  assert.equal(listedClean.issues, undefined);
});

test('publishCodexHost({ skipIfFreshMs }) skips lock/disk write when primary is fresh and deduplicates Windows pipe casing', async t => {
  const fixture = await nativeFixture(t);
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\Codex-FreshCase-${randomUUID()}`
    : `/tmp/codex-fresh-${randomUUID().slice(0, 12)}.sock`;

  const initial = publishCodexHost({ stateDir: fixture.stateDir, pipePath, threadId: 'fresh-thread-1' });
  assert.equal(initial.threadId, 'fresh-thread-1');

  // Hold a live state.lock owned by process.pid: any lock acquisition would block/throw state_busy!
  const lockPath = path.join(fixture.stateDir, 'state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'skip-fresh-lock', createdAt: Date.now() }));
  t.after(() => { try { fs.unlinkSync(lockPath); } catch {} });

  const syncSkipped = publishCodexHost({ stateDir: fixture.stateDir, pipePath, threadId: 'fresh-thread-1', skipIfFreshMs: 60_000 });
  assert.equal(syncSkipped.skipped, true);
  assert.equal(syncSkipped.record.publishedAt, initial.publishedAt);

  const asyncSkipped = await publishCodexHost({
    stateDir: fixture.stateDir,
    pipePath,
    threadId: 'fresh-thread-1',
    skipIfFreshMs: 60_000,
    signal: new AbortController().signal,
  });
  assert.equal(asyncSkipped.skipped, true);
  assert.equal(asyncSkipped.record.publishedAt, initial.publishedAt);

  if (process.platform === 'win32') {
    // Different casing on Windows pipe path still matches skipIfFreshMs without touching lock/disk!
    const caseSkipped = publishCodexHost({
      stateDir: fixture.stateDir,
      pipePath: pipePath.toUpperCase(),
      threadId: 'fresh-thread-1',
      skipIfFreshMs: 60_000,
    });
    assert.equal(caseSkipped.skipped, true);
  }

  fs.unlinkSync(lockPath);

  if (process.platform === 'win32') {
    // Forced write with different casing deduplicates case-insensitively to 1 host record.
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipePath.toLowerCase(), threadId: 'fresh-thread-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipePath.toUpperCase(), threadId: 'fresh-thread-1' });
    const hosts = getCodexHosts({ stateDir: fixture.stateDir });
    assert.equal(hosts.length, 1, 'Windows pipe path casing must deduplicate case-insensitively');
  }

  // Aged primary record is NOT skipped and updates publishedAt.
  const hostFile = path.join(fixture.stateDir, 'codex-host.json');
  const staleDoc = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
  staleDoc.publishedAt = Date.now() - 120_000;
  fs.writeFileSync(hostFile, JSON.stringify(staleDoc));
  const refreshed = publishCodexHost({ stateDir: fixture.stateDir, pipePath, threadId: 'fresh-thread-1', skipIfFreshMs: 60_000 });
  assert.notEqual(refreshed.skipped, true);
  assert.ok(refreshed.publishedAt > staleDoc.publishedAt);
});

test('R1-3: multi-context -32000 stall breaks immediately per pipe and is never hidden behind secondary unchecked cutoff', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  let listCallsPipe1 = 0;
  const pipe1 = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      listCallsPipe1++;
      socket.write(encodeFrame({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: 'Handler stalled' },
      }));
    },
  });
  for (const threadId of ['ctx-a', 'ctx-b', 'ctx-c']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe1.pipePath, threadId });
  }
  const ctx = claudeCaller(fixture);
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx),
    err => /RPC error -32000/.test(err.message) && /Codex Desktop app-tools handler stalled/.test(err.message),
  );
  assert.equal(listCallsPipe1, 1, 'a -32000 handler stall must break out of the per-pipe context loop immediately');

  // A second pipe reaches either its own timeout or the shared discovery deadline.
  const fixture2 = await claudeFixture(t);
  const stall32000Pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled handler' } }));
    },
  });
  const slowSecondPipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      // Leave list_threads unanswered.
    },
  });
  // Publish slowSecondPipe first, stall32000Pipe second -> getCodexHosts returns newest (stall32000Pipe) first!
  publishCodexHost({ stateDir: fixture2.stateDir, pipePath: slowSecondPipe.pipePath, threadId: 'ctx-slow-2' });
  publishCodexHost({ stateDir: fixture2.stateDir, pipePath: stall32000Pipe.pipePath, threadId: 'ctx-32000-1' });
  for (const [listMs, budgetMs, observed] of [
    [3000, 1200, /could not be checked/],
    [800, 6000, /did not answer in time/],
  ]) {
    const mixed = { ...claudeCaller(fixture2), desktop: { connectMs: 1500, catalogMs: 2000, listMs, budgetMs } };
    const facts = text => {
      assert.match(text, /RPC error -32000.*Codex Desktop app-tools handler stalled/);
      assert.match(text, /list_threads reply timeout/);
      assert.match(text, observed);
    };
    await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, mixed), error => {
      facts(error.message);
      assert.equal(error.reason, 'internal_error');
      assert.equal(errorOutcome(error).retry, 'after_fix');
      assert.match(error.message, /Restart Codex Desktop, then retry the same call/);
      assert.doesNotMatch(error.message, /\. Retry the same call/);
      return true;
    });
    const doctor = await executeBridgeTool('bridge_doctor', {}, mixed);
    const check = doctor.checks.find(c => c.name === 'codex_context');
    facts(check.detail);
    assert.equal(doctor.issues.find(issue => issue.check === 'codex_context').reason, 'internal_error');
    assert.doesNotMatch(check.detail, /retry|restart/i);
  }

  const healthy = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"visible","kind":"codex"}]}' }] });
  } });
  publishCodexHost({ stateDir: fixture2.stateDir, pipePath: healthy.pipePath, threadId: 'visible-context' });
  const partial = await executeBridgeTool('list_conversations', { app: 'codex' }, claudeCaller(fixture2));
  assert.deepEqual(partial.conversations.map(row => row.id), ['visible']);
  const warning = partial.warnings.join(' ');
  assert.match(warning, /RPC error -32000.*list_threads reply timeout/);
  assert.doesNotMatch(warning, /\. Retry the same call/);
});

test('R1-4: cache-hit dead/broken pipes never inflate report.compatible, and unverified-presence dead pipes never block delivery to sole live Desktop pipe', windowsOnly, async t => {
  // 1a. Cache-hit pipe that later fails with route_unavailable (socket close) + second failing pipe
  //     must NOT inflate report.compatible into a fake "Could not verify which Desktop instance" (route_unverified)!
  {
    const fixture = await claudeFixture(t);
    let dropPipe1 = false;
    const pipe1 = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (dropPipe1) { socket.destroy(); return; }
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"t1","kind":"codex"}]}' }],
        });
      },
    });
    const pipe2 = await mockPipe(t, {
      framed: true,
      onMessage(_message, socket) { socket.destroy(); },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe1.pipePath, threadId: 'ctx-cache-1' });
    const ctx = claudeCaller(fixture);
    // Warm compatible catalog cache for pipe1
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    // Now pipe1 starts closing sockets AND pipe2 is registered (livePipes.size === 2, survivingPipes === 2)
    dropPipe1 = true;
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe2.pipePath, threadId: 'ctx-cache-2' });

    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'target-x',
        transport: 'desktop',
        message: 'both pipes broken',
        message_id: 'r1-4-cache-broken',
      }, ctx),
      err => {
        assert.equal(err.reason, 'route_unavailable', `expected route_unavailable, got ${err.reason}: ${err.message}`);
        assert.doesNotMatch(err.message, /Could not verify which Desktop instance/);
        return true;
      },
    );
  }

  // 1b. Two dead unverified-presence LOCAL\\ pipes (one warmed in catalog cache, then closed)
  //     must report route_unavailable (never fake route_unverified).
  {
    const fixture = await claudeFixture(t);
    const localPipePath = `\\\\.\\pipe\\LOCAL\\r1-4-cache-dead-${randomUUID()}`;
    const deadLocalPipe2 = `\\\\.\\pipe\\LOCAL\\r1-4-dead-2-${randomUUID()}`;
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const len = pending.readUInt32LE(0);
          if (pending.length < len + 4) return;
          const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
          pending = pending.subarray(len + 4);
          if (msg.method === 'tools/list') answer(socket, msg.id, { tools: [messageTool, listTool] });
          else answer(socket, msg.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"t1","kind":"codex"}]}' }] });
        }
      });
    });
    await new Promise(resolve => server.listen(localPipePath, resolve));
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    });
    // Publish deadLocalPipe2 first, then localPipePath so localPipePath is checked first (non-fast-path with livePipes.size === 2)
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: localPipePath, threadId: 'ctx-local-1' });
    const ctx = claudeCaller(fixture);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
    // Re-publish so localPipePath (with un-accepted context) is checked before deadLocalPipe2
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: deadLocalPipe2, threadId: 'ctx-local-2' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: localPipePath, threadId: 'ctx-local-other' });

    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'target-x',
        transport: 'desktop',
        message: 'both pipes dead',
        message_id: 'r1-4-all-dead',
      }, ctx),
      err => {
        const reason = err.reason ?? err.outcome?.reason;
        assert.equal(reason, 'route_unavailable', `expected route_unavailable, got ${reason}: ${err.message}`);
        assert.doesNotMatch(err.message, /Could not verify which Desktop instance/);
        return true;
      },
    );
  }

  // 2. Sole live Desktop pipe + unverified-presence dead LOCAL\\ pipe in BOTH orders (live-first AND dead-first)
  //    delivers to a target_id outside list_threads without throwing route_unverified!
  for (const order of ['live-first', 'dead-first']) {
    await t.test(order, async sub => {
      const fixture = await claudeFixture(sub);
      const sentTargets = [];
      const live = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          if (message.params.tool === 'list_threads') {
            return answer(socket, message.id, {
              success: true,
              contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'some-other-thread', kind: 'codex' }] }) }],
            });
          }
          sentTargets.push(message.params.arguments.threadId);
          answer(socket, message.id, { success: true, contentItems: [] });
        },
      });
      const unverifiedDead = `\\\\.\\pipe\\LOCAL\\r1-4-unverified-dead-${randomUUID()}`;
      if (order === 'live-first') {
        // getCodexHosts returns most-recently-published first -> publish dead first, live second!
        publishCodexHost({ stateDir: fixture.stateDir, pipePath: unverifiedDead, threadId: 'dead-ctx' });
        publishCodexHost({ stateDir: fixture.stateDir, pipePath: live.pipePath, threadId: 'live-ctx' });
      } else {
        publishCodexHost({ stateDir: fixture.stateDir, pipePath: live.pipePath, threadId: 'live-ctx' });
        publishCodexHost({ stateDir: fixture.stateDir, pipePath: unverifiedDead, threadId: 'dead-ctx' });
      }

      const sent = await executeBridgeTool('send', {
        app: 'codex',
        target_id: 'older-unlisted-target',
        transport: 'desktop',
        message: `deliver ${order}`,
        message_id: `r1-4-${order}`,
      }, claudeCaller(fixture));
      assert.equal(sent.delivery.status, 'submitted');
      assert.deepEqual(sentTargets, ['older-unlisted-target']);
    });
  }
});

test('R1-5: shouldEvictCatalog evicts on request_rejected and post-write transport/protocol failures, while deliver() preserves acceptedContexts on deadline/cancel', windowsOnly, async t => {
  // 1. Evict on request_rejected (-32602 Invalid app tool request) and post-write socket close / invalid tool result.
  for (const mode of ['request_rejected', 'post_write_close', 'invalid_tool_result']) {
    await t.test(`evict on ${mode}`, async sub => {
      const fixture = await claudeFixture(sub);
      let injectFault = false;
      const codex = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          if (message.params.tool === 'list_threads') {
            return answer(socket, message.id, {
              success: true,
              contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'evict-target', kind: 'codex' }] }) }],
            });
          }
          if (injectFault) {
            if (mode === 'request_rejected') {
              socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Invalid app tool request' } }));
            } else if (mode === 'post_write_close') {
              socket.destroy();
            } else {
              answer(socket, message.id, { invalidResult: true });
            }
            return;
          }
          answer(socket, message.id, { success: true, contentItems: [] });
        },
      });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'ctx-evict' });
      const ctx = claudeCaller(fixture);
      const toolLists = () => codex.messages.filter(m => m.message.method === 'tools/list').length;

      await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
      assert.equal(toolLists(), 1);
      injectFault = true;
      await assert.rejects(executeBridgeTool('send', {
        app: 'codex', target_id: 'evict-target', transport: 'desktop', message: 'fail once', message_id: `evict-${mode}-1`,
      }, ctx));
      injectFault = false;
      await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
      assert.equal(toolLists(), 2, `${mode} must evict cached catalog so next call re-fetches tools/list`);
    });
  }

  // 2. deliver() preserves acceptedContexts AND cached catalog on BRIDGE_DEADLINE and AbortError cancellation.
  for (const mode of ['deadline', 'cancel']) {
    await t.test(`preserve acceptedContexts on ${mode}`, async sub => {
      const fixture = await claudeFixture(sub);
      let stallDiscovery = false;
      let abortSend = null;
      const codex = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          if (message.params.tool === 'list_threads') {
            if (stallDiscovery) return; // intentionally stall discovery
            return answer(socket, message.id, {
              success: true,
              contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'keep-ctx-target', kind: 'codex' }] }) }],
            });
          }
          if (abortSend) {
            const trigger = abortSend;
            abortSend = null;
            trigger();
            return;
          }
          answer(socket, message.id, { success: true, contentItems: [] });
        },
      });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'ctx-keep' });
      const ctx = claudeCaller(fixture);
      await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
      assert.equal(codex.messages.filter(m => m.message.method === 'tools/list').length, 1);

      const ac = new AbortController();
      abortSend = () => {
        if (mode === 'deadline') ac.abort(new CallDeadlineError({ phase: 'dispatch', elapsedMs: 500, deadlineMs: 55_000 }));
        else ac.abort();
      };
      await assert.rejects(executeBridgeTool('send', {
        app: 'codex', target_id: 'keep-ctx-target', transport: 'desktop', message: 'aborted send', message_id: `keep-${mode}-1`,
      }, { ...ctx, signal: ac.signal }));

      // Now stall list_threads: next send must STILL skip list_threads and reuse both acceptedContexts & cached catalog!
      stallDiscovery = true;
      const next = await executeBridgeTool('send', {
        app: 'codex', target_id: 'keep-ctx-target', transport: 'desktop', message: 'reuses context', message_id: `keep-${mode}-2`,
      }, ctx);
      assert.equal(next.delivery.status, 'submitted');
      assert.equal(codex.messages.filter(m => m.message.method === 'tools/list').length, 1, `${mode} must not evict cached catalog`);
      assert.equal(codex.messages.filter(m => m.message.params?.tool === 'list_threads').length, 1, `${mode} must preserve acceptedContexts`);
    });
  }
});

test('R1-7: bridge-service sets accurate call phases for bridge_panel, list_deliveries, panel_history, and bridge_doctor', async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'reg');
  fs.mkdirSync(registryDir, { recursive: true });
  const codexPipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\phase-test-${randomUUID()}`
    : `/tmp/phase-${randomUUID().slice(0, 12)}.sock`;
  const codexDesktopCtx = {
    stateDir: fixture.stateDir,
    registryDir,
    metadata: { 'x-codex-turn-metadata': { thread_id: 'phase-owner' } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codexPipe, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. bridge_panel catalog scan deadline reports phase 'route' (not 'caller').
  const panelCall = startCall({ deadlineMs: 120 });
  t.after(() => panelCall.dispose());
  await assert.rejects(
    executeBridgeTool('bridge_panel', {}, {
      ...codexDesktopCtx,
      signal: panelCall.signal,
      antigravity: {
        list({ signal }) {
          return new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => reject(new Error('panelCall deadline did not fire')), 5_000);
            signal.addEventListener('abort', () => {
              clearTimeout(keepAlive);
              reject(signal.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      },
    }),
    err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'route' && /during route discovery/.test(err.message),
  );

  // 2. list_deliveries sets phase 'lookup' before reading ledger.
  const deliveriesCall = startCall({ deadlineMs: 10_000 });
  t.after(() => deliveriesCall.dispose());
  await executeBridgeTool('list_deliveries', {}, { ...codexDesktopCtx, signal: deliveriesCall.signal });
  assert.equal(callPhaseOf(deliveriesCall.signal), 'lookup');

  // 3. panel_history sets phase 'lookup' before reading conversation history.
  const historyCall = startCall({ deadlineMs: 10_000 });
  t.after(() => historyCall.dispose());
  await executeBridgeTool('panel_history', { app: 'claude', session_id: randomUUID() }, { ...codexDesktopCtx, signal: historyCall.signal });
  assert.equal(callPhaseOf(historyCall.signal), 'lookup');

  // 4. bridge_doctor outer deadline firing inside nested callerBudget reports phase 'caller'.
  if (['win32', 'darwin'].includes(process.platform)) {
    const cf = await claudeFixture(t);
    const doctorCall = startCall({ deadlineMs: 120 });
    t.after(() => doctorCall.dispose());
    await assert.rejects(
      executeBridgeTool('bridge_doctor', {}, {
        stateDir: cf.stateDir,
        registryDir: cf.registryDir,
        parentPid: cf.record.pid,
        env: { CLAUDE_CODE_MESSAGING_SOCKET: cf.inbox.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        signal: doctorCall.signal,
        processProbe(_pid, { signal }) {
          return new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => reject(new Error('doctorCall deadline did not fire')), 5_000);
            signal.addEventListener('abort', () => {
              clearTimeout(keepAlive);
              reject(signal.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      }),
      err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'caller' && /during caller verification/.test(err.message),
    );
  }
});

test('R1-8: list_conversations propagates Antigravity subagent access_denied and signal stop instead of swallowing', async t => {
  const fixture = await nativeFixture(t);
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex' }, {
      stateDir: fixture.stateDir,
      registryDir: path.join(fixture.root, 'absent'),
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      metadata: {
        'antigravity.google/conversation_id': 'subagent-conv-1',
        'antigravity.google/parent_conversation_id': 'main-conv-1',
      },
    }),
    err => err.reason === 'access_denied' && /subagent/i.test(err.message),
  );
});

test('R1-9: Codex Desktop caller list_conversations honors config.desktop timeouts and desktopPhaseSummary uses neutral context wording', windowsOnly, async t => {
  // 1. Codex Desktop caller list_conversations honors tight config.desktop.catalogMs and listMs (no 10 s hang).
  const fixture = await nativeFixture(t);
  const hangCatalog = await mockPipe(t, { framed: true, onMessage() { /* intentionally silent */ } });
  const started1 = Date.now();
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, {
      stateDir: fixture.stateDir,
      metadata: { 'openai/threadId': 'desktop-caller-ctx' },
      env: { CODEX_APP_TOOLS_PIPE_PATH: hangCatalog.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      desktop: { connectMs: 120, catalogMs: 150, listMs: 150, budgetMs: 500 },
    }),
    err => err.reason === 'route_unverified',
  );
  assert.ok(Date.now() - started1 < 2000, 'Codex Desktop caller tools/list must honor config.desktop.catalogMs');

  const hangList = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
      // list_threads intentionally silent
    },
  });
  const started2 = Date.now();
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, {
      stateDir: fixture.stateDir,
      metadata: { 'openai/threadId': 'desktop-caller-ctx-2' },
      env: { CODEX_APP_TOOLS_PIPE_PATH: hangList.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      desktop: { connectMs: 120, catalogMs: 500, listMs: 150, budgetMs: 1000 },
    }),
    err => err.reason === 'route_unverified',
  );
  assert.ok(Date.now() - started2 < 2000, 'Codex Desktop caller list_threads must honor config.desktop.listMs');

  // 2. R4O03: desktopPhaseSummary uses neutral "1 context" wording (never "saved context") on an unsaved current pipe!
  const stallUnsaved = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'stalled' } }));
    },
  });
  const doc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent'),
    parentPid: 2_147_483_647,
    env: { CODEX_APP_TOOLS_PIPE_PATH: stallUnsaved.pipePath, CODEX_THREAD_ID: 'unsaved-ctx', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  const contextDetail = doc.checks.find(c => c.name === 'codex_context').detail;
  assert.match(contextDetail, /1 live pipe, 1 context\.\)$/);
  assert.doesNotMatch(contextDetail, /saved context/i);
});

test('R2-1: RPC -32000 Desktop handler stall preserves acceptedContexts across list/doctor/send and enables sole-pipe fallback', windowsOnly, async t => {
  // 1a. list_conversations & bridge_doctor hitting -32000 must NOT wipe acceptedContexts on a sole live pipe.
  {
    const fixture = await claudeFixture(t);
    let stallList = false;
    const codex = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (message.params.tool === 'list_threads') {
          if (stallList) {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Handler stalled' } }));
            return;
          }
          return answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'target-32000', kind: 'codex', title: 'T' }] }) }],
          });
        }
        answer(socket, message.id, { success: true, contentItems: [] });
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'ctx-32000-keep' });
    const ctx = claudeCaller(fixture);
    const listCalls = () => codex.messages.filter(m => m.message.params?.tool === 'list_threads').length;

    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
    assert.equal(listCalls(), 1);
    stallList = true;
    await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx), /RPC error -32000/);
    assert.equal(listCalls(), 2);
    const doc = await executeBridgeTool('bridge_doctor', {}, ctx);
    assert.match(doc.checks.find(c => c.name === 'codex_context').detail, /RPC error -32000/);
    assert.equal(listCalls(), 3);

    // Send must STILL reuse acceptedContexts (0 additional list_threads calls) and succeed.
    const sent = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'target-32000',
      transport: 'desktop',
      message: 'delivered despite -32000 list_threads stall',
      message_id: 'r2-1-keep-after-list-doctor',
    }, ctx);
    assert.equal(sent.delivery.status, 'submitted');
    assert.equal(listCalls(), 3, 'send must skip list_threads by reusing preserved acceptedContexts');
  }

  // 1b. Two livePipes (live pipe with accepted context + unverified-presence dead LOCAL\\ pipe):
  //     -32000 on live pipe's list_threads populates acceptedFallback and delivers once dead pipe proves ENDPOINT_GONE.
  {
    const fixture = await claudeFixture(t);
    let stallList = false;
    const sentCalls = [];
    const live = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (message.params.tool === 'list_threads') {
          if (stallList) {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled handler' } }));
            return;
          }
          return answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'other-thread', kind: 'codex' }] }) }],
          });
        }
        sentCalls.push({ threadId: message.params.threadId, target: message.params.arguments.threadId });
        answer(socket, message.id, { success: true, contentItems: [] });
      },
    });
    const deadLocal = `\\\\.\\pipe\\LOCAL\\r2-1-dead-${randomUUID()}`;
    // Publish deadLocal before live so getCodexHosts returns live first (livePipes.size === 2).
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: deadLocal, threadId: 'dead-local-ctx' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: live.pipePath, threadId: 'ctx-fb-older' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: live.pipePath, threadId: 'ctx-fb-accepted' });
    const ctx = claudeCaller(fixture);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);

    stallList = true;
    const beforeSendListCalls = live.messages.filter(m => m.message.params?.tool === 'list_threads').length;
    const sent = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'target-sole-fallback',
      transport: 'desktop',
      message: 'sole-pipe fallback across -32000',
      message_id: 'r2-1-sole-fallback',
    }, ctx);
    assert.equal(sent.delivery.status, 'submitted');
    assert.deepEqual(sentCalls, [{ threadId: 'ctx-fb-accepted', target: 'target-sole-fallback' }]);
    assert.equal(
      live.messages.filter(m => m.message.params?.tool === 'list_threads').length - beforeSendListCalls,
      1,
      '-32000 must break out of the context loop after 1 call',
    );
  }

  // 1c. deliver() preserves acceptedContexts when send_message_to_thread itself returns RPC -32000.
  {
    const fixture = await claudeFixture(t);
    let stallList = false;
    let stallFirstSend = true;
    const codex = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (message.params.tool === 'list_threads') {
          if (stallList) {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled list' } }));
            return;
          }
          return answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'target-deliver-32000', kind: 'codex' }] }) }],
          });
        }
        if (stallFirstSend) {
          stallFirstSend = false;
          socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled send' } }));
          return;
        }
        answer(socket, message.id, { success: true, contentItems: [] });
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'ctx-deliver-32000' });
    const ctx = claudeCaller(fixture);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);

    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'target-deliver-32000',
        transport: 'desktop',
        message: 'first send hits -32000',
        message_id: 'r2-1-deliver-1',
      }, ctx),
      err => err.deliveryUnknown === true && /RPC error -32000/.test(err.message),
    );

    stallList = true;
    const second = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'target-deliver-32000',
      transport: 'desktop',
      message: 'second send reuses preserved context',
      message_id: 'r2-1-deliver-2',
    }, ctx);
    assert.equal(second.delivery.status, 'submitted');
    assert.equal(codex.messages.filter(m => m.message.method === 'tools/list').length, 1, '-32000 send must preserve cached catalog');
    assert.equal(codex.messages.filter(m => m.message.params?.tool === 'list_threads').length, 1, '-32000 send must preserve acceptedContexts');
  }
});

test('R2-2: cold pipe dying with ENDPOINT_GONE between tools/list and list_threads reverts report.compatible and decrements contextCount', windowsOnly, async t => {
  // 2a. bridge_doctor on a cold pipe that answers tools/list then closes before list_threads must NOT report codex_tools pass
  //     and must record live: 0, contexts: 0 in diagnostics.
  {
    const fixture = await claudeFixture(t);
    t.after(() => resetDiagnosticsCache());
    let dieServer;
    const sockets = new Set();
    const pipePath = `\\\\.\\pipe\\r2-2-die-midprobe-${randomUUID()}`;
    dieServer = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const len = pending.readUInt32LE(0);
          if (pending.length < len + 4) return;
          const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
          pending = pending.subarray(len + 4);
          if (msg.method === 'tools/list') {
            answer(socket, msg.id, { tools: [messageTool, listTool] });
            socket.end();
            dieServer.close();
          }
        }
      });
    });
    await new Promise(resolve => dieServer.listen(pipePath, resolve));
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (dieServer.listening) await new Promise(resolve => dieServer.close(resolve));
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath, threadId: 'ctx-midprobe-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath, threadId: 'ctx-midprobe-2' });

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      ...claudeCaller(fixture),
      env: { ...claudeCaller(fixture).env, MULTI_AGENT_BRIDGE_LOG: 'debug' },
    });
    assert.equal(doc.checks.find(c => c.name === 'codex_tools').status, 'fail', 'gone cold pipe must revert report.compatible to 0');
    assert.equal(doc.checks.find(c => c.name === 'codex_context').status, 'fail');
    const events = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 });
    const doctorEvent = events.find(ev => ev.op === 'bridge_doctor' && ev.phase === 'finish');
    assert.equal(doctorEvent?.counts?.live, 0);
    assert.equal(doctorEvent?.counts?.contexts, 0);
  }

  // 2b. Cold pipe dying between tools/list and list_threads + two other broken pipes must report route_unavailable
  //     (never stale report.compatible -> fake route_unverified "Could not verify which Desktop instance").
  {
    const fixture = await claudeFixture(t);
    const sockets = new Set();
    const dyingPipePath = `\\\\.\\pipe\\r2-2-die-multi-${randomUUID()}`;
    const dyingServer = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const len = pending.readUInt32LE(0);
          if (pending.length < len + 4) return;
          const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
          pending = pending.subarray(len + 4);
          if (msg.method === 'tools/list') {
            answer(socket, msg.id, { tools: [messageTool, listTool] });
            socket.end();
            dyingServer.close();
          }
        }
      });
    });
    await new Promise(resolve => dyingServer.listen(dyingPipePath, resolve));
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (dyingServer.listening) await new Promise(resolve => dyingServer.close(resolve));
    });
    const broken1 = await mockPipe(t, { framed: true, onMessage(_msg, socket) { socket.destroy(); } });
    const broken2 = await mockPipe(t, { framed: true, onMessage(_msg, socket) { socket.destroy(); } });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: broken2.pipePath, threadId: 'ctx-broken-2' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: broken1.pipePath, threadId: 'ctx-broken-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: dyingPipePath, threadId: 'ctx-dying-1' });

    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'target-r2-2',
        transport: 'desktop',
        message: 'cold pipe dies mid-probe',
        message_id: 'r2-2-multi-broken',
      }, claudeCaller(fixture)),
      err => {
        assert.equal(err.reason, 'route_unavailable', `expected route_unavailable, got ${err.reason}: ${err.message}`);
        assert.doesNotMatch(err.message, /Could not verify which Desktop instance/);
        return true;
      },
    );
  }

  // 2c. Unverified dead LOCAL\\ pipe (2 contexts) failing tools/list with ENDPOINT_GONE + live pipe (1 context) hitting -32000
  //     must subtract runtimeGoneContexts so phase summary reports "1 live pipe, 1 context", not "3 contexts".
  {
    const fixture = await claudeFixture(t);
    const deadLocal = `\\\\.\\pipe\\LOCAL\\r2-2-dead-local-${randomUUID()}`;
    const stalledLive = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'stalled' } }));
      },
    });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: deadLocal, threadId: 'dead-ctx-a' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: deadLocal, threadId: 'dead-ctx-b' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: stalledLive.pipePath, threadId: 'live-ctx-only' });

    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, claudeCaller(fixture)),
      err => {
        assert.match(err.message, /1 live pipe, 1 context\.\)/);
        assert.doesNotMatch(err.message, /3 contexts/);
        return true;
      },
    );
  }
});

test('R2-4: call phase transitions cover list_conversations caller hooks, terminal queue fallback dispatch, and bridge_doctor precheck', async t => {
  // 4a-1. list_conversations sets phase 'caller' before isAgCaller.
  {
    const fixture = await nativeFixture(t);
    const agCall = startCall({ deadlineMs: 10_000 });
    t.after(() => agCall.dispose());
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'codex' }, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent'),
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        signal: agCall.signal,
        metadata: {
          'antigravity.google/conversation_id': 'ag-sub-phase',
          'antigravity.google/parent_conversation_id': 'ag-main-phase',
        },
      }),
      { reason: 'access_denied' },
    );
    assert.equal(callPhaseOf(agCall.signal), 'caller');
  }

  // 4a-2. list_conversations sets phase 'caller' before isOcCaller.
  {
    const fixture = await nativeFixture(t);
    const ocCall = startCall({ deadlineMs: 150 });
    t.after(() => ocCall.dispose());
    let observedPhase;
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'codex' }, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent'),
        opencodeClient: true,
        metadata: { 'ai.opencode/sessionID': 'ses_phase_oc_1' },
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        signal: ocCall.signal,
        opencode: {
          url: 'http://127.0.0.1:49222',
          fetch(_url, opts) {
            observedPhase = callPhaseOf(ocCall.signal);
            return new Promise((_resolve, reject) => {
              const keepAlive = setTimeout(() => reject(new Error('ocCall deadline did not fire')), 5_000);
              opts.signal.addEventListener('abort', () => {
                clearTimeout(keepAlive);
                reject(opts.signal.reason ?? new Error('aborted'));
              }, { once: true });
            });
          },
        },
      }),
      err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'caller' && /during caller verification/.test(err.message),
    );
    assert.equal(observedPhase, 'caller');
  }

  // 4b. deliver() sets phase 'dispatch' before queueToTerminalThread() after terminalPlan throws TerminalNotLoadedError.
  if (process.platform === 'win32') {
    const fixture = await claudeFixture(t);
    const targetThreadUuid = randomUUID();
    const daemon = await fakeDaemon(t, {
      threads: [{ id: targetThreadUuid, statusByRead: [{ type: 'idle' }, { type: 'notLoaded' }] }],
    });
    const fq = await fakeQueue(t, { mode: 'hang' });
    const qCall = startCall({ deadlineMs: 15_000 });
    t.after(() => qCall.dispose());

    const sendPromise = executeBridgeTool('send', {
      app: 'codex',
      target_id: targetThreadUuid,
      transport: 'terminal',
      message: 'queue fallback phase test',
      message_id: 'r2-4-queue-phase',
    }, {
      ...claudeCaller(fixture),
      env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath },
      daemon: daemon.daemon,
      queue: fq.queue,
      signal: qCall.signal,
    });

    const waitUntil = Date.now() + 5_000;
    while (fq.queueCalls().length === 0 && Date.now() < waitUntil) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(fq.queueCalls().length, 1, 'queue fallback should have started');
    const phaseDuringQueue = callPhaseOf(qCall.signal);
    qCall.cancel(new CallDeadlineError(qCall.signal));
    await assert.rejects(sendPromise);
    assert.equal(phaseDuringQueue, 'dispatch', 'phase must transition from precheck to dispatch before queueToTerminalThread');
  }

  // 4c. bridgeDoctor sets phase 'precheck' after callerBudget.dispose() (observed during lock wait in publishCodexHost).
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(fixture.stateDir, 'state.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'r2-4-precheck-lock', createdAt: Date.now() }));
    t.after(() => { try { fs.unlinkSync(lockPath); } catch {} });

    const precheckCall = startCall({ deadlineMs: 180 });
    t.after(() => precheckCall.dispose());
    const codexPipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\r2-4-precheck-${randomUUID()}`
      : `/tmp/r2-4-precheck-${randomUUID().slice(0, 12)}.sock`;
    await assert.rejects(
      executeBridgeTool('bridge_doctor', {}, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent'),
        metadata: { 'openai/threadId': 'r2-4-precheck-owner' },
        env: { CODEX_APP_TOOLS_PIPE_PATH: codexPipe, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        signal: precheckCall.signal,
      }),
      err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'precheck' && /during pre-write verification/.test(err.message),
    );
  }
});

test('R2-5: acceptedContexts prunes by socket presence (never wiping other stateDirs) and caps at 32 oldest-out entries', windowsOnly, async t => {
  // 5a. Querying stateDirB does NOT wipe a live pipe's acceptedContexts warmed in stateDirA; closing pipeA DOES prune it.
  {
    const fixtureA = await claudeFixture(t);
    const fixtureB = await claudeFixture(t);
    let stallA = false;
    const pipeA = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        if (message.params.tool === 'list_threads') {
          if (stallA) return; // intentionally stall discovery
          return answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'chat-a', kind: 'codex' }] }) }],
          });
        }
        answer(socket, message.id, { success: true, contentItems: [] });
      },
    });
    const pipeB = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'chat-b', kind: 'codex' }] }) }],
        });
      },
    });
    publishCodexHost({ stateDir: fixtureA.stateDir, pipePath: pipeA.pipePath, threadId: 'ctx-a' });
    publishCodexHost({ stateDir: fixtureB.stateDir, pipePath: pipeB.pipePath, threadId: 'ctx-b' });
    const ctxA = claudeCaller(fixtureA);
    const ctxB = claudeCaller(fixtureB);

    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxA);
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxB);

    stallA = true;
    const sentA = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'chat-a',
      transport: 'desktop',
      message: 'stateDirB did not wipe pipeA',
      message_id: 'r2-5-cross-statedir',
    }, ctxA);
    assert.equal(sentA.delivery.status, 'submitted');
    assert.equal(pipeA.messages.filter(m => m.message.params?.tool === 'list_threads').length, 1);

    // Close pipeA, run stateDirB scan (presence-based pruning drops dead pipeA), then re-bind pipeA's exact path.
    const pipeAPath = pipeA.pipePath;
    await pipeA.close();
    await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxB);

    let reboundListCalls = 0;
    const reboundSockets = new Set();
    const rebound = net.createServer(socket => {
      reboundSockets.add(socket);
      socket.on('close', () => reboundSockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const len = pending.readUInt32LE(0);
          if (pending.length < len + 4) return;
          const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
          pending = pending.subarray(len + 4);
          if (msg.method === 'tools/list') answer(socket, msg.id, { tools: [messageTool, listTool] });
          else if (msg.params?.tool === 'list_threads') {
            reboundListCalls++;
            answer(socket, msg.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"chat-a","kind":"codex"}]}' }] });
          } else answer(socket, msg.id, { success: true, contentItems: [] });
        }
      });
    });
    await new Promise(resolve => rebound.listen(pipeAPath, resolve));
    t.after(async () => {
      for (const s of reboundSockets) s.destroy();
      await new Promise(resolve => rebound.close(resolve));
    });

    const sentAfterPrune = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'chat-a',
      transport: 'desktop',
      message: 'must re-prove pruned pipeA',
      message_id: 'r2-5-after-prune',
    }, ctxA);
    assert.equal(sentAfterPrune.delivery.status, 'submitted');
    assert.equal(reboundListCalls, 1, 'presence-based pruning must evict closed pipeA from acceptedContexts');
  }

  // 5b. Cap at CATALOG_CACHE_MAX (32) oldest-out entries: inserting 33 live pipes evicts pipe #0 while retaining pipe #32.
  {
    const base = await claudeFixture(t);
    let stallOldest = false;
    let stallNewest = false;
    const pipes = [];
    const stateDirs = [];
    for (let i = 0; i < 33; i++) {
      const idx = i;
      const pipe = await mockPipe(t, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          if (message.params.tool === 'list_threads') {
            if ((idx === 0 && stallOldest) || (idx === 32 && stallNewest)) return; // intentionally stall
            return answer(socket, message.id, {
              success: true,
              contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: `cap-chat-${idx}`, kind: 'codex' }] }) }],
            });
          }
          answer(socket, message.id, { success: true, contentItems: [] });
        },
      });
      const dir = path.join(base.root, `cap-state-${idx}`);
      publishCodexHost({ stateDir: dir, pipePath: pipe.pipePath, threadId: `cap-ctx-${idx}` });
      pipes.push(pipe);
      stateDirs.push(dir);
      await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, {
        ...claudeCaller(base),
        stateDir: dir,
      });
    }

    stallOldest = true;
    stallNewest = true;
    const fastNewest = await executeBridgeTool('send', {
      app: 'codex',
      target_id: 'cap-chat-32',
      transport: 'desktop',
      message: 'newest stays cached',
      message_id: 'r2-5-cap-newest',
    }, {
      ...claudeCaller(base),
      stateDir: stateDirs[32],
      desktop: { catalogMs: 300, listMs: 150, budgetMs: 600 },
    });
    assert.equal(fastNewest.delivery.status, 'submitted');
    assert.equal(pipes[32].messages.filter(m => m.message.params?.tool === 'list_threads').length, 1);

    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'cap-chat-0',
        transport: 'desktop',
        message: 'oldest was evicted',
        message_id: 'r2-5-cap-oldest',
      }, {
        ...claudeCaller(base),
        stateDir: stateDirs[0],
        desktop: { catalogMs: 300, listMs: 150, budgetMs: 600 },
      }),
      { reason: 'route_unverified' },
    );
    assert.equal(
      pipes[0].messages.filter(m => m.message.params?.tool === 'list_threads').length,
      2,
      'oldest pipe #0 must be evicted after 32 newer inserts and therefore re-probe list_threads',
    );
  }
});

test('R2-6: readPanelEnvValue honors last-key case-insensitive env lookup on win32 during bridge_panel scan coalescing', async t => {
  const fixture = await nativeFixture(t);
  const owner = `codex-env-case-${randomUUID()}`;
  const dirA = path.join(fixture.root, 'claude-a');
  const dirB = path.join(fixture.root, 'claude-b');
  const registryDir = path.join(fixture.root, 'reg-env-case');
  fs.mkdirSync(path.join(dirA, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dirB, 'projects'), { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  const gates = [];
  let scanCount = 0;
  const antigravity = {
    async list({ signal }) {
      scanCount++;
      let release;
      const gate = new Promise((resolve, reject) => {
        release = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      });
      gates.push(release);
      await gate;
      return { conversations: [], warnings: [] };
    },
  };
  const pipe = `\\\\.\\pipe\\env-case-${randomUUID()}`;
  const makeCtx = env => ({
    platform: 'win32',
    stateDir: fixture.stateDir,
    registryDir,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipe, MULTI_AGENT_BRIDGE_DAEMON: 'off', ...env },
    antigravity,
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));

  // 1. { CLAUDE_CONFIG_DIR: dirA, claude_config_dir: dirB } must resolve dirB on win32 and NOT coalesce with { CLAUDE_CONFIG_DIR: dirA }.
  const pOverride = executeBridgeTool('bridge_panel', {}, makeCtx({ CLAUDE_CONFIG_DIR: dirA, claude_config_dir: dirB }));
  while (gates.length < 1) await tick();
  const pDirA = executeBridgeTool('bridge_panel', {}, makeCtx({ CLAUDE_CONFIG_DIR: dirA }));
  while (gates.length < 2) await tick();
  assert.equal(scanCount, 2, 'later lowercase claude_config_dir must not coalesce with earlier exact-case CLAUDE_CONFIG_DIR on win32');

  // 2. Concurrent call with { CLAUDE_CONFIG_DIR: dirB } MUST coalesce with { CLAUDE_CONFIG_DIR: dirA, claude_config_dir: dirB }.
  const pDirB = executeBridgeTool('bridge_panel', {}, makeCtx({ CLAUDE_CONFIG_DIR: dirB }));
  await tick();
  assert.equal(scanCount, 2, 'equivalent effective dirB must coalesce with overridden key');

  // 3. { CLAUDE_CONFIG_DIR: dirA, claude_config_dir: '' } resolves empty string and must NOT coalesce with dirA or dirB.
  const pCleared = executeBridgeTool('bridge_panel', {}, makeCtx({ CLAUDE_CONFIG_DIR: dirA, claude_config_dir: '' }));
  while (gates.length < 3) await tick();
  assert.equal(scanCount, 3, 'later empty lowercase key must override earlier exact-case key on win32');

  for (const release of gates) release();
  await Promise.all([pOverride, pDirA, pDirB, pCleared]);
});

test('R2-7: bridge_doctor preserves invalid_argument detail and diagnosis for OpenCode callers with invalid MULTI_AGENT_BRIDGE_OPENCODE_URL', async t => {
  const fixture = await nativeFixture(t);
  const badUrl = 'https://remote.example.com:4096/secret-path';
  const doc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent-registry'),
    opencodeClient: true,
    metadata: { 'ai.opencode/sessionID': 'ses_invalid_url_1' },
    env: {
      MULTI_AGENT_BRIDGE_OPENCODE_URL: badUrl,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(doc.application, 'opencode');
  assert.equal(doc.ready, false);
  const callerCheck = doc.checks.find(c => c.name === 'caller');
  assert.equal(callerCheck.status, 'fail');
  assert.match(callerCheck.detail, /loopback http:\/\/ URL with an explicit port/);
  assert.doesNotMatch(callerCheck.detail, /Run this tool from an OpenCode v2 conversation/);
  assert.deepEqual(
    doc.issues.find(issue => issue.check === 'caller'),
    { check: 'caller', status: 'fail', reason: 'invalid_argument' },
  );
  assert.deepEqual(doc.diagnosis, {
    reason: 'invalid_argument',
    next_action: 'Set MULTI_AGENT_BRIDGE_OPENCODE_URL to a loopback http:// URL with an explicit port (for example http://127.0.0.1:4096).',
  });
  assert.equal(JSON.stringify(doc).includes(badUrl), false, 'bridge_doctor must never echo raw invalid URL');
});

test('R4-1: list_conversations swallows only unidentified Antigravity misses and rethrows access_denied, legacy-host caller_unverified, malformed/conflicting metadata, and toolCallId hook conflicts', async t => {
  const fixture = await nativeFixture(t);
  const emptyRegistry = path.join(fixture.root, 'absent-registry');
  const baseCtx = {
    stateDir: fixture.stateDir,
    registryDir: emptyRegistry,
    antigravityClient: true,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. Hookless main-session list_conversations (unidentified: true) succeeds cleanly.
  const hookless = await executeBridgeTool('list_conversations', { app: 'claude' }, baseCtx);
  assert.equal(hookless.app, 'claude');
  assert.deepEqual(hookless.conversations, []);

  // 2. Subagent access_denied is rethrown.
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, {
      ...baseCtx,
      metadata: {
        'antigravity.google/conversation_id': 'ag-sub-r4-1',
        'antigravity.google/parent_conversation_id': 'ag-main-r4-1',
      },
    }),
    err => err.reason === 'access_denied' && /subagent/i.test(err.message),
  );

  // 3. Legacy-host caller_unverified from LS subagent check is rethrown (not swallowed).
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, {
      ...baseCtx,
      metadata: { 'antigravity.google/conversation_id': 'ag-legacy-r4-1' },
      antigravity: {
        async get() {
          throw failure('Legacy Antigravity host cannot verify subagent status.', 'caller_unverified', { application: 'antigravity' });
        },
      },
    }),
    err => err.reason === 'caller_unverified',
  );

  // 4. Malformed x-antigravity-turn-metadata is rethrown (not swallowed).
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, {
      ...baseCtx,
      metadata: { 'x-antigravity-turn-metadata': '{not-valid-json' },
    }),
    err => err.reason === 'caller_invalid' && /turn metadata/i.test(err.message),
  );

  // 5. Conflicting _meta conversation IDs are rethrown (not swallowed).
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, {
      ...baseCtx,
      metadata: {
        'antigravity.google/conversation_id': 'ag-conv-left',
        conversationId: 'ag-conv-right',
      },
    }),
    err => err.reason === 'caller_invalid' && /Conflicting/i.test(err.message),
  );

  // 6. toolCallId hook conflict against _meta conversation ID is rethrown (not swallowed).
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'ag-hook-owner',
    toolCallId: 'tc-r4-1-conflict',
    toolName: 'list_conversations',
    event: 'PreToolUse',
  });
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, {
      ...baseCtx,
      metadata: {
        'antigravity.google/conversation_id': 'ag-meta-owner',
        'antigravity.google/tool_call_id': 'tc-r4-1-conflict',
      },
    }),
    err => err.reason === 'caller_unverified' && /conflicts/i.test(err.message),
  );
});

test('R4-2: cold and warm multi-pipe Desktop deliver() surface real -32000 and route_unavailable failures while keeping multi-instance ambiguity fail-closed', windowsOnly, async t => {
  // 2a & 2b: Cold-cache AND warm-cache multi-pipe -32000 stalls both surface internal_error (-32000), never fake route_unverified.
  for (const mode of ['cold', 'warm']) {
    await t.test(`${mode} multi-pipe -32000`, async sub => {
      const fixture = await claudeFixture(sub);
      let stall = mode === 'cold';
      const makePipe = id => mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          if (stall) {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled handler' } }));
            return;
          }
          answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id, kind: 'codex' }] }) }],
          });
        },
      });
      const pipe1 = await makePipe('warm-1');
      const pipe2 = await makePipe('warm-2');
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe1.pipePath, threadId: 'ctx-multi-1' });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe2.pipePath, threadId: 'ctx-multi-2' });
      const ctx = claudeCaller(fixture);
      if (mode === 'warm') {
        await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctx);
        stall = true;
      }
      await assert.rejects(
        executeBridgeTool('send', {
          app: 'codex',
          target_id: 'target-r4-2-stall',
          transport: 'desktop',
          message: `${mode} multi-pipe -32000`,
          message_id: `r4-2-${mode}-32000`,
        }, ctx),
        err => {
          assert.equal(err.reason, 'internal_error', `${mode}: expected internal_error, got ${err.reason}: ${err.message}`);
          assert.match(err.message, /RPC error -32000/);
          assert.doesNotMatch(err.message, /Could not verify which Desktop instance/);
          return true;
        },
      );
    });
  }

  // 2c: Cold-cache multi-pipe socket drops after tools/list surface route_unavailable, never fake route_unverified.
  {
    const fixture = await claudeFixture(t);
    const makeDroppingPipe = () => mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
        socket.destroy();
      },
    });
    const drop1 = await makeDroppingPipe();
    const drop2 = await makeDroppingPipe();
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: drop1.pipePath, threadId: 'ctx-drop-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: drop2.pipePath, threadId: 'ctx-drop-2' });
    await assert.rejects(
      executeBridgeTool('send', {
        app: 'codex',
        target_id: 'target-r4-2-drop',
        transport: 'desktop',
        message: 'cold multi-pipe socket drop',
        message_id: 'r4-2-cold-drop',
      }, claudeCaller(fixture)),
      err => {
        assert.equal(err.reason, 'route_unavailable', `expected route_unavailable, got ${err.reason}: ${err.message}`);
        assert.doesNotMatch(err.message, /Could not verify which Desktop instance/);
        return true;
      },
    );
  }

  // 2d: Multi-instance ambiguity still fails closed with route_unverified when any surviving pipe listed threads (non-empty OR empty).
  for (const listedThreads of [[{ id: 'other-thread', kind: 'codex' }], []]) {
    const label = listedThreads.length ? 'fallbackCandidate' : 'empty';
    await t.test(`ambiguous multi-pipe fails closed on ${label}`, async sub => {
      const fixture = await claudeFixture(sub);
      const listingPipe = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: listedThreads }) }],
          });
        },
      });
      const stalledPipe = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
          socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Stalled peer' } }));
        },
      });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: stalledPipe.pipePath, threadId: 'ctx-ambig-stall' });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: listingPipe.pipePath, threadId: 'ctx-ambig-list' });
      await assert.rejects(
        executeBridgeTool('send', {
          app: 'codex',
          target_id: 'unlisted-ambiguous-target',
          transport: 'desktop',
          message: `ambiguous ${label}`,
          message_id: `r4-2-ambig-${label}`,
        }, claudeCaller(fixture)),
        err => {
          assert.equal(err.reason, 'route_unverified', `${label}: expected route_unverified, got ${err.reason}: ${err.message}`);
          assert.match(err.message, /Could not verify which Desktop instance/);
          return true;
        },
      );
    });
  }
});

test('R4-3: global presence-pruning sweep evicts compatibleCatalogs for closed pipes from other stateDirs without wiping live pipes', windowsOnly, async t => {
  const fixtureA = await claudeFixture(t);
  const fixtureB = await claudeFixture(t);
  const pipeA = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      answer(socket, message.id, {
        success: true,
        contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"r4-3-a","kind":"codex"}]}' }],
      });
    },
  });
  const pipeB = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      answer(socket, message.id, {
        success: true,
        contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"r4-3-b","kind":"codex"}]}' }],
      });
    },
  });
  publishCodexHost({ stateDir: fixtureA.stateDir, pipePath: pipeA.pipePath, threadId: 'ctx-r4-3-a' });
  publishCodexHost({ stateDir: fixtureB.stateDir, pipePath: pipeB.pipePath, threadId: 'ctx-r4-3-b' });
  const ctxA = claudeCaller(fixtureA);
  const ctxB = claudeCaller(fixtureB);

  // Warm compatibleCatalogs for pipeA and pipeB, then verify scanning stateDirB preserves live pipeA's cached catalog.
  await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxA);
  await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxB);
  await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxA);
  assert.equal(pipeA.messages.filter(m => m.message.method === 'tools/list').length, 1, 'live pipeA catalog must not be wiped by stateDirB scan');

  // Close pipeA, run stateDirB scan (triggers global presence-pruning sweep), then re-bind pipeA's exact path.
  const pipeAPath = pipeA.pipePath;
  await pipeA.close();
  await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxB);

  let reboundToolsListCalls = 0;
  let reboundListCalls = 0;
  const reboundSockets = new Set();
  const rebound = net.createServer(socket => {
    reboundSockets.add(socket);
    socket.on('close', () => reboundSockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const len = pending.readUInt32LE(0);
        if (pending.length < len + 4) return;
        const msg = JSON.parse(pending.subarray(4, len + 4).toString('utf8'));
        pending = pending.subarray(len + 4);
        if (msg.method === 'tools/list') {
          reboundToolsListCalls++;
          answer(socket, msg.id, { tools: [messageTool, listTool] });
        } else if (msg.params?.tool === 'list_threads') {
          reboundListCalls++;
          answer(socket, msg.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"r4-3-a-rebound","kind":"codex"}]}' }] });
        } else {
          answer(socket, msg.id, { success: true, contentItems: [] });
        }
      }
    });
  });
  await new Promise(resolve => rebound.listen(pipeAPath, resolve));
  t.after(async () => {
    for (const s of reboundSockets) s.destroy();
    await new Promise(resolve => rebound.close(resolve));
  });

  const listed = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, ctxA);
  assert.deepEqual(listed.conversations.map(c => c.id), ['r4-3-a-rebound']);
  assert.equal(reboundToolsListCalls, 1, 'global presence-pruning sweep must evict closed pipeA from compatibleCatalogs');
  assert.equal(reboundListCalls, 1, 'global presence-pruning sweep must also evict closed pipeA from acceptedContexts');
});

test('R5-P2-2: retry_failed on a legacy to_codex failed record without requestedTransport fails closed with a non-contradictory message', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  let sendAttempts = 0;
  const codex = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
      if (message.params?.tool === 'list_threads') {
        return answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"legacy-target","kind":"codex"}]}' }],
        });
      }
      sendAttempts++;
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Invalid app tool request' } }));
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'legacy-ctx' });
  const ctx = claudeCaller(fixture);
  const args = {
    app: 'codex',
    target_id: 'legacy-target',
    message: 'Legacy retryable failure',
    message_id: 'r5-legacy-no-transport',
  };
  await assert.rejects(
    executeBridgeTool('send', args, ctx),
    err => err.outcome?.delivered === false && err.outcome?.record?.status === 'failed',
  );
  assert.equal(sendAttempts, 1);

  // Strip requestedTransport from the stored ledger record to simulate a legacy pre-binding failure.
  const ledger = getSession({ stateDir: fixture.stateDir, threadId: `claude:${fixture.record.sessionId}` });
  const state = JSON.parse(fs.readFileSync(ledger.stateFile, 'utf8'));
  const keys = Object.keys(state.messages);
  assert.equal(keys.length, 1);
  delete state.messages[keys[0]].requestedTransport;
  fs.writeFileSync(ledger.stateFile, JSON.stringify(state, null, 2));

  // Retrying with default transport ('auto') or explicit transport ('desktop') fails closed with retry: 'new_id' without claiming 'bound to transport "auto"'.
  for (const transport of [undefined, 'desktop']) {
    await assert.rejects(
      executeBridgeTool('send', {
        ...args,
        ...(transport ? { transport } : {}),
        retry_failed: true,
      }, ctx),
      err => {
        assert.equal(err.reason, 'invalid_argument');
        assert.deepEqual(err.outcome, {
          delivered: false,
          retry: 'new_id',
          reason: 'invalid_argument',
          record: { message_id: args.message_id, status: 'failed' },
        });
        assert.match(err.message, /No new send was made\. This message_id was recorded without a bound transport\. Retrying requires a fresh message_id without retry_failed\./);
        assert.doesNotMatch(err.message, /bound to transport "auto"/i);
        return true;
      },
    );
  }
  assert.equal(sendAttempts, 1, 'legacy unbound retry refusal must not dispatch another send');
});

test('R5-P2-5: bridge_doctor sets diagnosis.next_action for Desktop-only outbound callers on RPC -32000 handler stall while keeping check.detail facts-only', windowsOnly, async t => {
  for (const [label, stallOn] of [['list_threads', 'list_threads'], ['tools/list', 'tools/list']]) {
    await t.test(`handler stall on ${label}`, async sub => {
      const fixture = await claudeFixture(sub);
      const codex = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list' && stallOn !== 'tools/list') {
            return answer(socket, message.id, { tools: [messageTool, listTool] });
          }
          socket.write(encodeFrame({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'Handler stalled' },
          }));
        },
      });
      publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: `ctx-r5-p2-5-${label}` });
      const doctor = await executeBridgeTool('bridge_doctor', {}, claudeCaller(fixture));
      assert.equal(doctor.ready, false);
      const contextCheck = doctor.checks.find(c => c.name === 'codex_context');
      assert.equal(contextCheck.status, 'fail');
      assert.match(contextCheck.detail, /RPC error -32000/);
      assert.match(contextCheck.detail, /Codex Desktop app-tools handler stalled/);
      assert.doesNotMatch(contextCheck.detail, /\b(?:retry|restart|relaunch|open|run|install|start|stop|enable|check)\b/i,
        `codex_context.detail must remain strictly facts-only: ${contextCheck.detail}`);
      assert.deepEqual(doctor.diagnosis, {
        reason: 'internal_error',
        next_action: 'Restart Codex Desktop, then retry the same call.',
      });
    });
  }
});

test('R7-8: diagnostics logs delivery_unconfirmed on deliveryUnknown, rescans on rollover/pruning races, tail-reads oversized segments, and honors win32 parseLogConfig', async t => {
  // 8a. diagReasonOf logs delivery_unconfirmed for deliveryUnknown errors and honors error.outcome.reason.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const trace1 = 'aa11bb22cc33dd44';
    const trace2 = 'ee55ff6600112233';
    const trace3 = '445566778899aabb';

    const rawUnknown = Object.assign(new Error('socket closed post-write'), { deliveryUnknown: true });
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', trace: trace1 }, async () => {
        await diagSpan({ phase: 'dispatch' }, () => { throw rawUnknown; });
      }),
      err => err === rawUnknown,
    );
    const ev1 = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: trace1 });
    assert.deepEqual(ev1.map(e => [e.phase, e.reason, e.delivered]), [
      ['dispatch', 'delivery_unconfirmed', 'unknown'],
      ['finish', 'delivery_unconfirmed', 'unknown'],
    ]);

    const preWriteTaggedUnknown = failure('dropped after write', 'route_unavailable', { deliveryUnknown: true });
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', trace: trace2 }, async () => {
        await diagSpan({ phase: 'dispatch' }, () => { throw preWriteTaggedUnknown; });
      }),
      err => err === preWriteTaggedUnknown,
    );
    const ev2 = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: trace2 });
    assert.deepEqual(ev2.map(e => [e.phase, e.reason, e.delivered]), [
      ['dispatch', 'delivery_unconfirmed', 'unknown'],
      ['finish', 'delivery_unconfirmed', 'unknown'],
    ]);

    const withOutcome = Object.assign(new Error('settlement failed'), {
      reason: 'internal_error',
      outcome: { reason: 'settlement_failed', delivered: true, retry: 'no' },
    });
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', trace: trace3 }, async () => {
        await diagSpan({ phase: 'settle' }, () => { throw withOutcome; });
      }),
      err => err === withOutcome,
    );
    const ev3 = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: trace3 });
    assert.deepEqual(ev3.map(e => [e.phase, e.reason, e.delivered]), [
      ['settle', 'settlement_failed', true],
      ['finish', 'settlement_failed', true],
    ]);
  }

  // 8b. segmentCache detects external rollover to index + 1 and rescans instead of writing stale segment.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    resetDiagnosticsCache();
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    const opts = { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => fixedNow };
    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'before_rollover' }, opts);

    const diagDir = path.join(fixture.stateDir, 'diagnostics');
    const seg0 = path.join(diagDir, 'bridge-20261220-00.jsonl');
    const seg1 = path.join(diagDir, 'bridge-20261220-01.jsonl');
    const seg0Before = fs.readFileSync(seg0, 'utf8');
    fs.writeFileSync(seg1, `${JSON.stringify({ v: 1, ts: '2026-12-20T12:00:01.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'external_seg1' })}\n`, { mode: 0o600 });

    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'after_rollover' }, opts);
    assert.equal(fs.readFileSync(seg0, 'utf8'), seg0Before, 'must not keep appending to stale cached segment 00');
    assert.match(fs.readFileSync(seg1, 'utf8'), /after_rollover/);
  }

  // 8c. Pruning race: st.nlink === 0 (POSIX unlinked open fd) and Windows create=false EPERM/EACCES/EBUSY rescan instead of dropping batches.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    resetDiagnosticsCache();
    const fixedNow = Date.UTC(2026, 11, 20, 13, 0, 0);
    const opts = { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => fixedNow };
    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'seed_nlink0' }, opts);

    const diagDir = path.join(fixture.stateDir, 'diagnostics');
    const seg0 = path.join(diagDir, 'bridge-20261220-00.jsonl');
    const seg1 = path.join(diagDir, 'bridge-20261220-01.jsonl');

    // Simulate unlinked open fd (nlink === 0) on first fstatSync while seg0 was pruned.
    const origFstat = fs.fstatSync;
    let simulatedUnlinked = false;
    t.mock.method(fs, 'fstatSync', (fd, ...rest) => {
      const st = origFstat(fd, ...rest);
      if (!simulatedUnlinked) {
        simulatedUnlinked = true;
        fs.unlinkSync(seg0);
        fs.writeFileSync(seg1, `${JSON.stringify({ v: 1, ts: '2026-12-20T13:00:01.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'peer_seg1' })}\n`, { mode: 0o600 });
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 0 });
      }
      return st;
    });
    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'recovered_after_nlink0' }, opts);
    fs.fstatSync.mock.restore();
    assert.equal(simulatedUnlinked, true);
    assert.ok(readDiagnosticEvents({ stateDir: fixture.stateDir }).some(ev => ev.detail === 'recovered_after_nlink0'));

    if (process.platform === 'win32') {
      // Simulate Windows STATUS_DELETE_PENDING (EPERM) on cached seg1 (create === false) while seg2 exists.
      const seg2 = path.join(diagDir, 'bridge-20261220-02.jsonl');
      const origOpen = fs.openSync;
      let simulatedDeletePending = false;
      t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
        if (!simulatedDeletePending && target === seg1 && !(flags & fs.constants.O_CREAT)) {
          simulatedDeletePending = true;
          fs.unlinkSync(seg1);
          fs.writeFileSync(seg2, `${JSON.stringify({ v: 1, ts: '2026-12-20T13:00:02.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'peer_seg2' })}\n`, { mode: 0o600 });
          throw Object.assign(new Error('STATUS_DELETE_PENDING'), { code: 'EPERM' });
        }
        return origOpen(target, flags, ...rest);
      });
      diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'recovered_after_delete_pending' }, opts);
      fs.openSync.mock.restore();
      assert.equal(simulatedDeletePending, true);
      assert.ok(readDiagnosticEvents({ stateDir: fixture.stateDir }).some(ev => ev.detail === 'recovered_after_delete_pending'));
    }
  }

  // 8d. Oversized segment (> MAX_READ_SEGMENT_BYTES) reads the LAST maxBytes tail, dropping head & partial leading line.
  {
    const fixture = await nativeFixture(t);
    const diagDir = path.join(fixture.stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const now = Date.UTC(2026, 11, 20, 18, 0, 0);
    const headSentinel = `${JSON.stringify({ v: 1, ts: '2026-12-20T17:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'error', op: 'send', detail: 'oldest_head_sentinel' })}\n`;
    const padLine = `${JSON.stringify({ v: 1, ts: '2026-12-20T17:30:00.000Z', pid: 1, comp: 'mcp', lvl: 'error', op: 'send', detail: 'padding_middle_event_for_tail_window' })}\n`;
    const tailSentinel = `${JSON.stringify({ v: 1, ts: '2026-12-20T17:59:59.000Z', pid: 1, comp: 'mcp', lvl: 'error', op: 'send', detail: 'newest_tail_sentinel' })}\n`;
    const repeatCount = Math.ceil((MAX_READ_SEGMENT_BYTES + 64 * 1024) / Buffer.byteLength(padLine, 'utf8'));
    fs.writeFileSync(path.join(diagDir, 'bridge-20261220-00.jsonl'), headSentinel + padLine.repeat(repeatCount) + tailSentinel, { mode: 0o600 });

    const tailEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 10_000, now });
    assert.ok(tailEvents.length > 100);
    assert.equal(tailEvents.at(-1).detail, 'newest_tail_sentinel', 'oversized segment must preserve newest tail events');
    assert.equal(tailEvents.some(ev => ev.detail === 'oldest_head_sentinel'), false, 'oversized segment must drop events older than the 544 KiB tail window');
  }

  // 8e. parseLogConfig honors last-key case-insensitive lookup on win32 and exact-case on POSIX.
  assert.deepEqual(parseLogConfig({ multi_agent_bridge_log: 'debug,stderr' }, { platform: 'win32' }), { level: 'debug', stderr: true });
  assert.deepEqual(
    parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'debug', multi_agent_bridge_log: 'error' }, { platform: 'win32' }),
    { level: 'error', stderr: false },
  );
  assert.deepEqual(
    parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'debug', multi_agent_bridge_log: '' }, { platform: 'win32' }),
    { level: 'warn', stderr: false },
  );
  assert.deepEqual(
    parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'debug', multi_agent_bridge_log: 'off' }, { platform: 'darwin' }),
    { level: 'debug', stderr: false },
  );
  assert.deepEqual(parseLogConfig({ multi_agent_bridge_log: 'debug' }, { platform: 'darwin' }), { level: 'warn', stderr: false });
});

test('R9 C8-P1-1: bridgeDoctor isolates per-provider sub-budget timeouts and unexpected errors, and aborts sibling probes on outer stop', async t => {
  // 1. Sub-budget expiry on Antigravity & OpenCode produces inconclusive warning (route_unverified)
  //    without discarding already-completed checks, and aborts hung provider signals.
  {
    const fixture = await nativeFixture(t);
    // Keep the event loop ref'd across pure mock promises while startCall()'s unref'd sub-budget timers run (Node 22 macOS).
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      let agSignal = null;
      let ocSignal = null;
      const report = await executeBridgeTool('bridge_doctor', {}, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent-registry'),
        parentPid: 2_147_483_647,
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        doctorBudgets: { antigravityMs: 40, opencodeMs: 40 },
        antigravity: {
          probe({ signal }) {
            agSignal = signal;
            return new Promise(() => {});
          },
        },
        opencode: {
          probe({ signal }) {
            ocSignal = signal;
            return new Promise(() => {});
          },
        },
      });
      assert.equal(agSignal?.aborted, true, 'Antigravity sub-budget signal must be aborted on expiry');
      assert.equal(ocSignal?.aborted, true, 'OpenCode sub-budget signal must be aborted on expiry');
      assert.ok(report.checks.some(c => c.name === 'platform'), 'completed platform check preserved');
      assert.ok(report.checks.some(c => c.name === 'state_directory'), 'completed state_directory check preserved');
      assert.ok(report.checks.some(c => c.name === 'caller'), 'completed caller check preserved');
      const agCheck = report.checks.find(c => c.name === 'antigravity_host');
      const ocCheck = report.checks.find(c => c.name === 'opencode_service');
      assert.equal(agCheck?.status, 'warning');
      assert.equal(ocCheck?.status, 'warning');
      assert.deepEqual(report.issues.find(i => i.check === 'antigravity_host'), {
        check: 'antigravity_host', status: 'warning', reason: 'route_unverified',
      });
      assert.deepEqual(report.issues.find(i => i.check === 'opencode_service'), {
        check: 'opencode_service', status: 'warning', reason: 'route_unverified',
      });
    } finally {
      clearTimeout(keepAlive);
    }
  }

  // 2. Unexpected provider error is isolated into fail (internal_error) without leaking private details or discarding sibling checks.
  {
    const fixture = await nativeFixture(t);
    const report = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: path.join(fixture.root, 'absent-registry'),
      parentPid: 2_147_483_647,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      antigravity: {
        async probe() {
          throw new Error('private secret antigravity explosion');
        },
      },
      opencode: {
        binaryAvailable: true,
        async probe() {
          return { reachable: true, version: '2.5.0', detail: 'OpenCode v2 local service (v2.5.0) is reachable and verified.' };
        },
      },
    });
    assert.equal(report.checks.find(c => c.name === 'antigravity_host')?.status, 'fail');
    assert.deepEqual(report.issues.find(i => i.check === 'antigravity_host'), {
      check: 'antigravity_host', status: 'fail', reason: 'internal_error',
    });
    assert.equal(report.checks.find(c => c.name === 'opencode_service')?.status, 'pass', 'sibling provider checks preserved');
    assert.doesNotMatch(JSON.stringify(report), /private secret antigravity explosion/);
  }

  // 3. Outer cancellation rethrows AbortError and aborts all linked provider signals via doctorAbort.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      const ac = new AbortController();
      let agSignal = null;
      let ocSignal = null;
      const doctorPromise = executeBridgeTool('bridge_doctor', {}, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent-registry'),
        parentPid: 2_147_483_647,
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        signal: ac.signal,
        antigravity: {
          probe({ signal }) {
            agSignal = signal;
            ac.abort();
            return new Promise(() => {});
          },
        },
        opencode: {
          probe({ signal }) {
            ocSignal = signal;
            return new Promise(() => {});
          },
        },
      });
      await assert.rejects(doctorPromise, { name: 'AbortError' });
      assert.equal(agSignal?.aborted, true);
      if (ocSignal) assert.equal(ocSignal.aborted, true);
    } finally {
      clearTimeout(keepAlive);
    }
  }
});

test('R9 C8-P2-6: inspectStateDirectory retries transient probe cleanup errors and never fabricates state_unavailable after linkSync succeeds', async t => {
  // 1. Transient EBUSY on unlinkSync and ENOTEMPTY on rmdirSync recover within the retry window and return pass.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const origUnlink = fs.unlinkSync;
    const origRmdir = fs.rmdirSync;
    let unlinkFaults = 0;
    let rmdirFaults = 0;
    t.mock.method(fs, 'unlinkSync', target => {
      if (String(target).includes('.link-check-') && unlinkFaults < 2) {
        unlinkFaults++;
        throw Object.assign(new Error('Simulated AV lock'), { code: 'EBUSY' });
      }
      return origUnlink(target);
    });
    t.mock.method(fs, 'rmdirSync', target => {
      if (String(target).includes('.link-check-') && rmdirFaults < 2) {
        rmdirFaults++;
        throw Object.assign(new Error('Simulated dir not empty'), { code: 'ENOTEMPTY' });
      }
      return origRmdir(target);
    });
    t.mock.method(Atomics, 'wait', () => 'timed-out');

    const report = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: path.join(fixture.root, 'absent-registry'),
      parentPid: 2_147_483_647,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    t.mock.restoreAll();
    assert.equal(unlinkFaults, 2);
    assert.equal(rmdirFaults, 2);
    assert.equal(report.checks.find(c => c.name === 'state_directory')?.status, 'pass');
    assert.equal(fs.readdirSync(fixture.stateDir).some(name => name.startsWith('.link-check-')), false, 'probe dir cleaned up');
  }

  // 2. Persistent AV lock on link cleanup after linkSync succeeded swallows non-fatal cleanup error without fabricating state_unavailable.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const origUnlink = fs.unlinkSync;
    const origRmdir = fs.rmdirSync;
    let fakeNow = 0;
    t.mock.method(performance, 'now', () => fakeNow);
    t.mock.method(Atomics, 'wait', () => { fakeNow += 100; return 'timed-out'; });
    let linkUnlinkHits = 0;
    let sourceUnlinked = false;
    t.mock.method(fs, 'unlinkSync', target => {
      const s = String(target);
      if (s.includes('.link-check-') && path.basename(s) === 'linked') {
        linkUnlinkHits++;
        throw Object.assign(new Error('Persistent AV lock'), { code: 'EBUSY' });
      }
      if (s.includes('.link-check-') && path.basename(s) === 'source') {
        sourceUnlinked = true;
      }
      return origUnlink(target);
    });
    t.mock.method(fs, 'rmdirSync', target => {
      if (String(target).includes('.link-check-')) {
        throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' });
      }
      return origRmdir(target);
    });

    const report = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: path.join(fixture.root, 'absent-registry'),
      parentPid: 2_147_483_647,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    t.mock.restoreAll();
    assert.ok(linkUnlinkHits >= 2, 'must retry transient unlink failure before giving up');
    assert.equal(sourceUnlinked, true, 'must still unlink source independently when link unlink fails');
    assert.equal(report.checks.find(c => c.name === 'state_directory')?.status, 'pass', 'must not fabricate state_unavailable after linkSync succeeded');
    assert.equal(report.issues.some(i => i.check === 'state_directory'), false);
  }
});

test('R9 C8-P2-7: runCoalescedPanelScan disposes upstream deadline timer immediately when last waiter aborts even if scan hangs', async t => {
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    const fixture = await nativeFixture(t);
    const owner = `codex-dispose-${randomUUID()}`;
    const claudeConfigDir = path.join(fixture.root, 'claude-config');
    const registryDir = path.join(fixture.root, 'registry');
    fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
    fs.mkdirSync(registryDir, { recursive: true });

    let scanStarted;
    const started = new Promise(resolve => { scanStarted = resolve; });
    let upstreamSignal = null;

    // Capture 55s deadline timer IDs created by startCall and track when clearTimeout releases them.
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const pending55sTimers = new Set();
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      const id = origSetTimeout(fn, ms, ...args);
      if (ms >= 50_000 && ms <= 60_000) pending55sTimers.add(id);
      return id;
    });
    t.mock.method(globalThis, 'clearTimeout', id => {
      pending55sTimers.delete(id);
      return origClearTimeout(id);
    });

    const ac = new AbortController();
    const panelPromise = executeBridgeTool('bridge_panel', {}, {
      stateDir: fixture.stateDir,
      registryDir,
      signal: ac.signal,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        CODEX_APP_TOOLS_PIPE_PATH: process.platform === 'win32' ? `\\\\.\\pipe\\unused-${randomUUID()}` : `/tmp/unused-${randomUUID().slice(0, 12)}.sock`,
        CLAUDE_CONFIG_DIR: claudeConfigDir,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
      antigravity: {
        list({ signal }) {
          upstreamSignal = signal;
          scanStarted();
          // Deliberately ignore signal and never settle to prove upstream.dispose() runs on abort, not .finally().
          return new Promise(() => {});
        },
      },
    });

    await started;
    assert.ok(pending55sTimers.size >= 1, 'upstream 55s deadline timer should be active while scan runs');
    ac.abort();
    await assert.rejects(panelPromise, { name: 'AbortError' });
    assert.equal(upstreamSignal?.aborted, true);
    assert.equal(pending55sTimers.size, 0, 'all 55s deadline timers must be disposed immediately on abort even when scan hangs');
  } finally {
    clearTimeout(keepAlive);
  }
});
