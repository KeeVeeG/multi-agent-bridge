import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { ABNORMAL_CLOSE, DaemonUnavailableError, NOT_RUNNING_MESSAGE, TerminalNotLoadedError, openDaemon, queueTargetRefusal, queueToTerminalThread, readDaemonVersions } from '../lib/providers/codex/daemon.mjs';
import { CallDeadlineError, inquire, remainingMs, setCallPhase, startCall } from '../lib/call-time.mjs';
import { codexProvider, codexThreadId } from '../lib/providers/codex/index.mjs';
import { codexHome } from '../lib/providers/codex/settings.mjs';
import { resolveCodexExecutable } from '../lib/providers/codex/binary.mjs';
import { FrameDecoder } from '../lib/providers/codex/ws-jsonrpc.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { currentTraceId, hashRef, readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import { fakeDaemon, fakeQueue } from './codex-daemon-helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

test('openDaemon completes the WebSocket upgrade, initializes, and answers requests', async t => {
  const setup = await fakeDaemon(t, { threads: [{ id: 'a', originator: 'codex-tui' }] });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  const result = await connection.request('thread/list', { limit: 5 });
  assert.equal(result.data[0].id, 'a');
  assert.deepEqual(setup.requests().map(entry => entry.method), ['initialize', 'initialized', 'thread/list']);
  assert.deepEqual(setup.requests()[0].params.capabilities, { experimentalApi: true });
});

test('a JSON-RPC error rejects with its code and message and is not delivery-unknown for reads', async t => {
  const setup = await fakeDaemon(t, { threads: [] });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => connection.request('thread/read', { threadId: 'missing' }),
    error => error.rpcCode === -32600 && /thread not found/.test(error.rpcMessage) && !error.deliveryUnknown);
});

test('a daemon that is not running is reported plainly, without the OS error, and is never started', async t => {
  const setup = await fakeDaemon(t, { unreachable: true });
  await assert.rejects(() => openDaemon({ ...setup.daemon }),
    error => error instanceof DaemonUnavailableError && /No Codex daemon is running/.test(error.message) && !/os error/.test(error.message));
});

test('a missing Codex executable and the kill switch are reported as unavailable', async () => {
  await assert.rejects(() => openDaemon({ env: { MULTI_AGENT_BRIDGE_DAEMON: '', MULTI_AGENT_BRIDGE_CODEX_BIN: '', PATH: '', LOCALAPPDATA: '', APPDATA: '' } }),
    error => error instanceof DaemonUnavailableError && /not found/.test(error.message));
  // A partial env must not lift the kill switch forced on the test process.
  await assert.rejects(() => openDaemon({ env: { PATH: process.env.PATH } }),
    error => error instanceof DaemonUnavailableError && /disabled/.test(error.message));
  await assert.rejects(() => openDaemon({ env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } }),
    error => error instanceof DaemonUnavailableError && /disabled/.test(error.message));
});

test('Windows honors a mixed-case daemon opt-out before resolving either executable', { skip: process.platform !== 'win32' }, async () => {
  const env = { MULTI_AGENT_BRIDGE_DAEMON: '', multi_agent_bridge_daemon: 'off', MULTI_AGENT_BRIDGE_CODEX_BIN: 'absent' };
  await assert.rejects(openDaemon({ env }), /disabled/);
  await assert.rejects(queueToTerminalThread({ env, threadId: randomUUID(), text: 'fixture' }), /disabled/);
});

test('the kill switch accepts the usual spellings of off, and nothing else disables terminal support', async () => {
  for (const value of ['OFF', ' off ', '0', 'false', 'No', 'disabled']) {
    await assert.rejects(() => openDaemon({ env: { MULTI_AGENT_BRIDGE_DAEMON: value } }),
      error => error instanceof DaemonUnavailableError && /disabled/.test(error.message), JSON.stringify(value));
    assert.equal(await readDaemonVersions({ env: { MULTI_AGENT_BRIDGE_DAEMON: value } }), null);
  }
  for (const value of ['', 'on', 'offline']) {
    await assert.rejects(() => openDaemon({ env: { MULTI_AGENT_BRIDGE_DAEMON: value, MULTI_AGENT_BRIDGE_CODEX_BIN: '', PATH: '', LOCALAPPDATA: '', APPDATA: '' } }),
      error => /not found/.test(error.message), JSON.stringify(value));
  }
});

test('a daemon error is shown as bridge-owned text and kept verbatim only for classification', async t => {
  const setup = await fakeDaemon(t, { threads: [], errors: { 'thread/list': { code: -32603, message: 'failed to read C:\\Users\\Jane Doe\\.codex\\sessions' } } });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => connection.request('thread/list', {}), error =>
    error.message === 'Codex daemon: The request failed. Check the application for its diagnostic.' && /Jane Doe/.test(error.rpcMessage));
});

test('the supplied environment reaches the proxy, so an isolated CODEX_HOME selects its own daemon', async t => {
  const setup = await fakeDaemon(t, { threads: [] });
  const connection = await openDaemon({ ...setup.daemon, env: { CODEX_HOME: 'X:/isolated-codex-home' } });
  t.after(() => connection.close());
  assert.equal(setup.requests().find(entry => entry.method === 'initialize').codexHome, 'X:/isolated-codex-home');
});

test('a server-initiated request that reuses a pending id is ignored and the real answer still arrives', async t => {
  const setup = await fakeDaemon(t, { threads: [{ id: 'a', originator: 'codex-tui' }], serverRequestBefore: 'thread/list' });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  const result = await connection.request('thread/list', {});
  assert.equal(result.data[0].id, 'a');
});

test('a response with neither result nor error fails the connection and a written mutating request is delivery-unknown', async t => {
  const setup = await fakeDaemon(t, { threads: [], malformed: 'turn/start' });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => connection.request('turn/start', { threadId: 'x' }, { mutating: true }),
    error => error.deliveryUnknown === true && /malformed response/.test(error.message));
});

test('the daemon settles an accepted turn before failing on an invalid frame in the same read', async t => {
  const setup = await fakeDaemon(t, { corruptTurnSuffix: true });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  const result = await connection.request('turn/start', { threadId: 'x' }, { mutating: true });
  assert.equal(result.turn.id, 'turn-started');
  await assert.rejects(() => connection.request('thread/list', {}), /closed|reserved bits/);
  assert.equal(setup.requests().filter(request => request.method === 'turn/start').length, 1);
});

test('closing the connection settles a pending request instead of leaving it hanging', async t => {
  const setup = await fakeDaemon(t, { threads: [], silent: 'thread/read' });
  const connection = await openDaemon({ ...setup.daemon });
  const pending = connection.request('thread/read', { threadId: 'x' }, { timeoutMs: 60000 });
  await new Promise(resolve => setTimeout(resolve, 150));
  connection.close();
  await assert.rejects(() => pending, /connection was closed/);
});

test('a pre-aborted signal cancels before any process starts', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => openDaemon({ command: process.execPath, args: ['-e', 'process.exit(1)'], signal: controller.signal }),
    error => error.name === 'AbortError');
});

test('a connection lost after a mutating request was written is delivery-unknown', async t => {
  const setup = await fakeDaemon(t, { threads: [], dropAfter: 'turn/start' });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => connection.request('turn/start', { threadId: 'x' }, { mutating: true }),
    error => error.deliveryUnknown === true && /may already have arrived/.test(error.message));
});

import { listTerminalThreads, normalizeCodexThreadId, readTerminalThread, sendToTerminalThread } from '../lib/providers/codex/daemon.mjs';

const threads = [
  { id: 'desk-1', originator: 'Codex Desktop', name: 'Desktop chat' },
  { id: 'term-1', originator: 'codex-tui', name: 'Terminal one', cwd: 'F:/repo' },
  { id: 'exec-1', originator: 'codex_exec', name: 'Exec' },
  { id: 'term-2', originator: 'codex-tui', preview: 'Preview only' },
  { id: 'busy-1', originator: 'codex-tui', name: 'Busy', status: { type: 'active' } },
  { id: 'cold-1', originator: 'codex-tui', name: 'Cold', status: { type: 'notLoaded' } },
];

test('listTerminalThreads discovers every origin, follows pagination, and honors the limit', async t => {
  const setup = await fakeDaemon(t, { threads, pageSize: 2 });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  const all = await listTerminalThreads(connection, { limit: 30 });
  assert.deepEqual(all.map(chat => chat.thread_id), ['desk-1', 'term-1', 'exec-1', 'term-2', 'busy-1', 'cold-1']);
  assert.deepEqual(all[1], { thread_id: 'term-1', title: 'Terminal one', status: 'idle', cwd: 'F:/repo', host_id: 'local', source: 'terminal' });
  assert.equal(all[3].title, 'Preview only');
  assert.deepEqual((await listTerminalThreads(connection, { limit: 2 })).map(chat => chat.thread_id), ['desk-1', 'term-1']);
  assert.ok(setup.requests().filter(entry => entry.method === 'thread/list').every(entry => entry.params.sortKey === 'updated_at'));
});

test('readTerminalThread returns null for an unknown thread and accepts threads created in either client', async t => {
  const setup = await fakeDaemon(t, { threads });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  assert.equal(await readTerminalThread(connection, 'nope'), null);
  assert.equal((await readTerminalThread(connection, 'term-1')).id, 'term-1');
  assert.equal((await readTerminalThread(connection, 'desk-1')).id, 'desk-1');
});

test('thread ID normalization changes only the casing of an exact UUID', () => {
  const uuid = '01A13000-ABCD-7000-8000-000000000002';
  assert.equal(normalizeCodexThreadId(uuid), uuid.toLowerCase());
  for (const value of ['Term-1', 'Exact Chat Title', `${uuid}\n`, ` ${uuid}`, uuid.replaceAll('-', ''), null, undefined]) {
    assert.equal(normalizeCodexThreadId(value), value);
  }
});

test('daemon reads use canonical UUID identity and still reject a different UUID', async () => {
  const uuid = '01A13000-ABCD-7000-8000-000000000002';
  for (const returnedId of [uuid, uuid.toLowerCase()]) {
    const connection = { async request(method, params) {
      assert.equal(method, 'thread/read');
      assert.equal(params.threadId, uuid.toLowerCase());
      return { thread: { id: returnedId, status: { type: 'idle' } } };
    } };
    assert.equal((await readTerminalThread(connection, uuid)).id, uuid.toLowerCase());
  }
  const wrongThread = { async request() { return { thread: { id: randomUUID(), status: { type: 'idle' } } }; } };
  await assert.rejects(() => readTerminalThread(wrongThread, uuid), /different thread/);
});

test('the daemon takes ordinary input in idle and active threads without reading their turns', async t => {
  const uuid = '01A13000-ABCD-7000-8000-000000000002';
  const id = uuid.toLowerCase();
  for (const status of ['idle', 'active']) {
    const setup = await fakeDaemon(t, { threads: [{ id, originator: 'Codex Desktop', status: { type: status } }] });
    const connection = await openDaemon({ ...setup.daemon });
    t.after(() => connection.close());
    const messageId = `m-${status}`;
    const result = await sendToTerminalThread(connection, { threadId: uuid, text: 'hello', messageId });
    assert.deepEqual(result, { method: 'turn/start', turnId: status === 'active' ? 'turn-running' : 'turn-started' });
    const requests = setup.requests().filter(entry => entry.params?.threadId !== undefined);
    assert.deepEqual(requests, [
      { method: 'thread/read', params: { threadId: id, includeTurns: false } },
      { method: 'turn/start', params: { threadId: id, input: [{ type: 'text', text: 'hello' }], clientUserMessageId: messageId } },
    ]);
  }
});

test('discovery includes an old resumed Desktop-created thread before newer inactive threads', async () => {
  const stored = Array.from({ length: 60 }, (_, index) => ({
    id: `new-${index}`, originator: 'codex-tui', status: { type: 'notLoaded' }, createdAt: 100 + index, updatedAt: 100 + index,
  }));
  stored.push({ id: 'old-resumed', originator: 'Codex Desktop', status: { type: 'notLoaded' }, createdAt: 1, updatedAt: 1000 });
  const connection = { async request(method, params) {
    assert.equal(method, 'thread/list');
    const key = params.sortKey === 'updated_at' ? 'updatedAt' : 'createdAt';
    const sorted = [...stored].sort((left, right) => right[key] - left[key]);
    const offset = Number(params.cursor ?? 0);
    return { data: sorted.slice(offset, offset + params.limit), nextCursor: String(offset + params.limit) };
  } };
  const chats = await listTerminalThreads(connection, { limit: 30 });
  assert.equal(chats.length, 30);
  assert.equal(chats[0].thread_id, 'old-resumed');
});

test('discovery stops after the bounded page count even if the daemon keeps returning a cursor', async () => {
  let pages = 0;
  const connection = { async request() { pages++; return { data: [], nextCursor: 'same-cursor' }; } };
  assert.deepEqual([...await listTerminalThreads(connection, { budgetMs: 60000 })], []);
  assert.equal(pages, 40);
});

test('sendToTerminalThread starts an idle thread from either origin with exactly the allowed parameters', async t => {
  const setup = await fakeDaemon(t, { threads });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  for (const threadId of ['term-1', 'desk-1']) {
    const result = await sendToTerminalThread(connection, { threadId, text: 'hello', messageId: 'msg-1' });
    assert.deepEqual(result, { method: 'turn/start', turnId: 'turn-started' });
  }
  const sent = setup.requests().filter(entry => entry.method === 'turn/start');
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].params, { threadId: 'term-1', input: [{ type: 'text', text: 'hello' }], clientUserMessageId: 'msg-1' });
  assert.deepEqual(sent[1].params, { threadId: 'desk-1', input: [{ type: 'text', text: 'hello' }], clientUserMessageId: 'msg-1' });
  assert.equal(setup.requests().some(entry => /resume|inject_items/.test(entry.method)), false);
});

test('a send that cannot start is refused before any write and is not delivery-unknown', async t => {
  const setup = await fakeDaemon(t, { threads });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  for (const [threadId, pattern] of [['missing', /not found/], ['cold-1', /not loaded/]]) {
    await assert.rejects(() => sendToTerminalThread(connection, { threadId, text: 'x', messageId: 'm' }),
      error => pattern.test(error.message) && !error.deliveryUnknown, threadId);
  }
  assert.equal(setup.requests().some(entry => entry.method === 'turn/start'), false);
});

test('a mismatched daemon read cannot authorize a write to the selected thread', async () => {
  for (const returnedId of ['different-thread', undefined]) {
    const calls = [];
    const connection = { async request(method, params) {
      calls.push({ method, params });
      return { thread: { id: returnedId, originator: 'codex-tui', status: { type: 'idle' } } };
    } };
    await assert.rejects(() => readTerminalThread(connection, 'selected'), /different thread/);
    await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'selected', text: 'x', messageId: 'm' }),
      error => /different thread/.test(error.message) && !error.deliveryUnknown);
    assert.ok(calls.every(entry => entry.method === 'thread/read'));
    assert.ok(calls.every(entry => entry.params.threadId === 'selected'));
  }
});

test('a pre-acceptance message with the wrong code, and pre-write transport failures, are classified correctly', async t => {
  const wrongCode = await fakeDaemon(t, { threads, errors: { 'turn/start': { code: -32603, message: 'thread not found: term-1' } } });
  let connection = await openDaemon({ ...wrongCode.daemon });
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'term-1', text: 'x', messageId: 'm' }),
    error => error.deliveryUnknown === true);
  connection.close();
  const aborted = await fakeDaemon(t, { threads });
  connection = await openDaemon({ ...aborted.daemon });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'term-1', text: 'x', messageId: 'm', signal: controller.signal }),
    error => error.name === 'AbortError' && !error.deliveryUnknown);
  assert.equal(aborted.requests().some(entry => entry.method === 'turn/start'), false);
  connection.close();
});

test('error classification: proven pre-acceptance rejections fail cleanly, everything else is delivery-unknown', async t => {
  const clean = await fakeDaemon(t, { threads, errors: { 'turn/start': { code: -32600, message: 'thread not found: term-1' } } });
  let connection = await openDaemon({ ...clean.daemon });
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'term-1', text: 'x', messageId: 'm' }),
    error => !error.deliveryUnknown);
  connection.close();
  const unknown = await fakeDaemon(t, { threads, errors: { 'turn/start': { code: -32603, message: 'internal error' } } });
  connection = await openDaemon({ ...unknown.daemon });
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'term-1', text: 'x', messageId: 'm' }),
    error => error.deliveryUnknown === true && /may already have arrived/.test(error.message));
  connection.close();
  const dropped = await fakeDaemon(t, { threads, dropAfter: 'turn/start' });
  connection = await openDaemon({ ...dropped.daemon });
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'term-1', text: 'x', messageId: 'm' }),
    error => error.deliveryUnknown === true);
  connection.close();
});

test('the version check honors the kill switch from the process environment but not for an injected command', async () => {
  assert.equal(await readDaemonVersions({ env: { PATH: process.env.PATH } }), null);
  assert.deepEqual(await readDaemonVersions({ env: { PATH: process.env.PATH }, command: process.execPath,
    args: ['-e', "console.log(JSON.stringify({cliVersion:'1',appServerVersion:'2'}))"] }), { cli: '1', server: '2' });
});

test('a codex.cmd shim is refused with a clear message instead of throwing from spawn', async t => {
  const fixture = await nativeFixture(t);
  const shim = path.join(fixture.root, 'codex.cmd');
  fs.writeFileSync(shim, '');
  const env = { MULTI_AGENT_BRIDGE_CODEX_BIN: shim, MULTI_AGENT_BRIDGE_DAEMON: '' };
  await assert.rejects(() => openDaemon({ env }),
    error => error instanceof DaemonUnavailableError && /must point to a native Codex \.exe/.test(error.message));
  assert.equal(await readDaemonVersions({ env }), null);
});

test('terminal titles are collapsed to one line and capped at 200 characters', async t => {
  const preview = `${'line one with words\n'.repeat(30)}`.slice(0, 500);
  const setup = await fakeDaemon(t, { threads: [{ id: 'long', originator: 'codex-tui', preview }] });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  const [entry] = await listTerminalThreads(connection, { limit: 5 });
  assert.ok(entry.title.length > 0 && entry.title.length <= 200);
  assert.equal(/[\r\n]/.test(entry.title), false);
});

test('proxy stderr never reaches the unreachable message', async t => {
  const setup = await fakeDaemon(t, { unreachable: true, unreachableStderr: 'cannot connect to C:\\Users\\secret\\codex.sock now\n' });
  await assert.rejects(() => openDaemon({ ...setup.daemon }),
    error => error instanceof DaemonUnavailableError && /not reachable/.test(error.message) && !/secret|Users/.test(error.message));
});

test('an unconfirmed send into an active turn never issues a second mutation', async t => {
  const setup = await fakeDaemon(t, { threads, dropAfter: 'turn/start' });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'busy-1', text: 'x', messageId: 'm' }),
    error => error.deliveryUnknown === true);
  assert.deepEqual(setup.requests().map(entry => entry.method), ['initialize', 'initialized', 'thread/read', 'turn/start']);
});

test('a notLoaded thread is refused with TerminalNotLoadedError before any write', async t => {
  const setup = await fakeDaemon(t, { threads });
  const connection = await openDaemon({ ...setup.daemon });
  t.after(() => connection.close());
  await assert.rejects(() => sendToTerminalThread(connection, { threadId: 'cold-1', text: 'x', messageId: 'm' }),
    error => error instanceof TerminalNotLoadedError && error.name === 'TerminalNotLoadedError' &&
      /not loaded/.test(error.message) && !error.deliveryUnknown);
});

const QUEUE_ID = '01a13000-0000-7000-8000-000000000001';
const QUEUE_TARGET_ID = randomUUID();

test('queueToTerminalThread canonicalizes UUIDs and preserves exact message arguments', async t => {
  const setup = await fakeQueue(t, { mode: 'ok' });
  const text = 'line one\nline "two" and \'three\' back\\slash "C:\\dir\\" a\\\\"b end\\' + '\nnext \u00e9\u4e2d\ud83d\ude00 100% $HOME';
  const result = await queueToTerminalThread({ threadId: QUEUE_TARGET_ID.toUpperCase(), text, ...setup.queue });
  assert.deepEqual(result, { method: 'queue', queueId: QUEUE_ID });
  assert.deepEqual(setup.queueCalls().map(call => call.argv), [['queue', '--thread', QUEUE_TARGET_ID, '--message', text]]);
});

test('queue targets must be exact UUIDs: titles, empty values, and options never start a process', async t => {
  const setup = await fakeQueue(t, { mode: 'ok' });
  for (const threadId of ['My chat title', '', ' ', '--last', '--thread=another', 'thr-1',
    QUEUE_TARGET_ID.replaceAll('-', ''), ` ${QUEUE_TARGET_ID}`, `${QUEUE_TARGET_ID}\n`, null, undefined, 123]) {
    assert.match(queueTargetRefusal(threadId), /exact session UUID/);
    await assert.rejects(() => queueToTerminalThread({ threadId, text: 'x', ...setup.queue }),
      error => /exact session UUID/.test(error.message) && !error.deliveryUnknown);
  }
  assert.equal(setup.queueCalls().length, 0);
  assert.equal(queueTargetRefusal(QUEUE_TARGET_ID), null);
  assert.equal(queueTargetRefusal(QUEUE_TARGET_ID.toUpperCase()), null);
});

test('queue accepts the canonical lowercase UUID reported for an uppercase input UUID', async () => {
  const threadId = '01A13000-ABCD-7000-8000-000000000002';
  const result = await queueToTerminalThread({ threadId, text: 'x', command: process.execPath,
    args: ['-e', `console.log('Queued message ${QUEUE_ID} for thread ${threadId.toLowerCase()}.')`, '--'] });
  assert.deepEqual(result, { method: 'queue', queueId: QUEUE_ID });
});

test('queueToTerminalThread classifies outcomes: clean failures versus uncertain delivery', async t => {
  const clean = [['notfound', /not found in the Codex thread store/]];
  for (const [mode, pattern] of clean) {
    const setup = await fakeQueue(t, { mode });
    await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', ...setup.queue }),
      error => pattern.test(error.message) && !error.deliveryUnknown, mode);
  }
  for (const mode of ['fail', 'garbage', 'wrongthread']) {
    const setup = await fakeQueue(t, { mode });
    await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', ...setup.queue }),
      error => error.deliveryUnknown === true && /may already have arrived/.test(error.message), mode);
  }
});

test('a hanging queue process times out as uncertain and promptly', async t => {
  const setup = await fakeQueue(t, { mode: 'hang' });
  const started = Date.now();
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', timeoutMs: 400, ...setup.queue }),
    error => error.deliveryUnknown === true);
  assert.ok(Date.now() - started < 5000);
});

test('an abort after the queue process started is uncertain', async t => {
  const setup = await fakeQueue(t, { mode: 'hang' });
  const controller = new AbortController();
  const pending = queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', signal: controller.signal, ...setup.queue });
  const outcome = assert.rejects(() => pending, error => error.deliveryUnknown === true);
  for (let i = 0; i < 200 && setup.queueCalls().length === 0; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(setup.queueCalls().length, 1);
  controller.abort();
  await outcome;
});

test('queue pre-spawn refusals never start a process and are not uncertain', async t => {
  const setup = await fakeQueue(t, { mode: 'ok' });
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x'.repeat(16001), ...setup.queue }),
    error => /too long/.test(error.message) && !error.deliveryUnknown);
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'a\0b', ...setup.queue }),
    error => /NUL character/.test(error.message) && !error.deliveryUnknown);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', signal: controller.signal, ...setup.queue }),
    error => error.name === 'AbortError' && !error.deliveryUnknown);
  assert.equal(setup.queueCalls().length, 0);
});

test('a queue executable that cannot start is a clean failure', async t => {
  const fixture = await nativeFixture(t);
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', command: path.join(fixture.root, 'missing.exe') }),
    error => error.message === 'The Codex executable could not be started.' && !error.deliveryUnknown);
});

test('the queue route honors the kill switch and refuses a codex.cmd shim', async t => {
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'y', env: { PATH: process.env.PATH } }),
    error => error instanceof DaemonUnavailableError && /disabled/.test(error.message));
  const fixture = await nativeFixture(t);
  const shim = path.join(fixture.root, 'codex.cmd');
  fs.writeFileSync(shim, '');
  await assert.rejects(() => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'y',
    env: { MULTI_AGENT_BRIDGE_CODEX_BIN: shim, MULTI_AGENT_BRIDGE_DAEMON: '' } }),
    error => error instanceof DaemonUnavailableError && /must point to a native Codex \.exe/.test(error.message));
});

test('Wave 1C: readDaemonVersions honors AbortSignal and codexProvider.doctor forwards cancellation immediately', async t => {
  // 1. Pre-aborted signal returns null immediately without waiting for timeout.
  const preAborted = new AbortController();
  preAborted.abort();
  const tPre = Date.now();
  const preRes = await readDaemonVersions({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 15000)'],
    signal: preAborted.signal,
    timeoutMs: 15000,
  });
  assert.equal(preRes, null);
  assert.ok(Date.now() - tPre < 500, 'pre-aborted signal must resolve immediately');

  // 2. Mid-flight abort terminates a hanging version probe immediately.
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 80);
  const tMid = Date.now();
  let midRes;
  try {
    midRes = await readDaemonVersions({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 15000)'],
      signal: ac.signal,
      timeoutMs: 15000,
    });
  } finally {
    clearTimeout(abortTimer);
  }
  assert.equal(midRes, null);
  assert.ok(Date.now() - tMid < 2000, `aborted readDaemonVersions must stop promptly (took ${Date.now() - tMid}ms)`);

  // 3. codexProvider.doctor forwards signal to readDaemonVersions so doctor cancellation terminates it promptly.
  const fixture = await nativeFixture(t);
  const docAc = new AbortController();
  const docTimer = setTimeout(() => docAc.abort(), 100);
  const tDoc = Date.now();
  try {
    await assert.rejects(
      codexProvider.doctor(
        { signal: docAc.signal },
        {
          platform: 'win32',
          stateDir: fixture.stateDir,
          env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
          daemonVersion: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'], timeoutMs: 10000 },
        },
        { signal: docAc.signal },
      ),
      err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
    );
  } finally {
    clearTimeout(docTimer);
  }
  assert.ok(Date.now() - tDoc < 2000, `cancelled codexProvider.doctor must abort readDaemonVersions promptly (took ${Date.now() - tDoc}ms)`);
});

test('Wave 2B: Codex daemon_open, daemon_rpc, and queue cli_exec spans capture structured diagnostics without leaking secrets', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const secretMessage = 'CODEX_SECRET_QUEUE_BODY_776655';
  const secretPathStderr = 'C:\\Users\\PrivateUser\\secret\\codex.sock failed to connect: connection refused\n';

  // 1. daemon_open failure captures stderr_class without raw stderr!
  const down = await fakeDaemon(t, { unreachable: true, unreachableStderr: secretPathStderr });
  let openTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      openTrace = currentTraceId();
      return openDaemon({ ...down.daemon });
    }),
    err => err instanceof DaemonUnavailableError,
  );
  const openEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: openTrace, limit: 50 });
  const openSpan = openEvents.find(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.ok(openSpan, `expected codex daemon_open span; got ${JSON.stringify(openEvents)}`);
  assert.equal(openSpan.transport, 'daemon');
  assert.equal(openSpan.cli_kind, 'codex');
  assert.equal(openSpan.ok, false);
  assert.equal(openSpan.detail, 'daemon_not_running');
  assert.ok(openSpan.stderr_bytes > 0);

  // 2. daemon_rpc JSON-RPC error captures rpc_code + target_ref!
  const live = await fakeDaemon(t, { threads: [] });
  const conn = await openDaemon({ ...live.daemon });
  t.after(() => conn.close());
  let rpcTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', app: 'codex' }, () => {
      rpcTrace = currentTraceId();
      return conn.request('thread/read', { threadId: QUEUE_TARGET_ID });
    }),
    err => err.rpcCode === -32600,
  );
  const rpcEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: rpcTrace, limit: 50 });
  const rpcSpan = rpcEvents.find(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
  assert.ok(rpcSpan, `expected codex daemon_rpc span; got ${JSON.stringify(rpcEvents)}`);
  assert.equal(rpcSpan.rpc_code, -32600);
  assert.equal(rpcSpan.target_ref, hashRef('target', QUEUE_TARGET_ID));
  assert.equal(rpcSpan.detail, 'daemon_rpc_error');

  // 3. queueToTerminalThread failure captures phase: 'cli_exec', transport: 'queue', cli_kind: 'codex', exit_code, wrote, stderr_class!
  const failingQueue = await fakeQueue(t, { mode: 'fail' });
  let queueTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', app: 'codex' }, () => {
      queueTrace = currentTraceId();
      return queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: secretMessage, ...failingQueue.queue });
    }),
    err => err.deliveryUnknown === true,
  );
  const queueEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: queueTrace, limit: 50 });
  const queueSpan = queueEvents.find(e => e.comp === 'codex' && e.phase === 'cli_exec');
  assert.ok(queueSpan, `expected codex queue cli_exec span; got ${JSON.stringify(queueEvents)}`);
  assert.equal(queueSpan.transport, 'queue');
  assert.equal(queueSpan.cli_kind, 'codex');
  assert.equal(queueSpan.wrote, true);
  assert.equal(queueSpan.target_ref, hashRef('target', QUEUE_TARGET_ID));
  assert.equal(typeof queueSpan.stderr_class, 'string');

  // 4. Zero secrets or raw stderr leaked on disk!
  const diagDir = path.join(fixture.stateDir, 'diagnostics');
  const rawDiag = fs.readdirSync(diagDir).map(n => fs.readFileSync(path.join(diagDir, n), 'utf8')).join('\n');
  for (const forbidden of [secretMessage, 'PrivateUser', 'codex.sock', QUEUE_TARGET_ID]) {
    assert.equal(rawDiag.includes(forbidden), false, `Codex diagnostics must never leak ${forbidden}`);
  }
});

test('v2.1.1: Windows localized os error 10050/10054 suppresses optional daemon errors and ATTEMPT_TIMEOUT/BRIDGE_DEADLINE never log ABORT_ERR', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  // 1. Windows Winsock 10050 (WSAENETDOWN) and 10054 (WSAECONNRESET) with localized Russian text
  //    must classify as daemon_not_running (ok: true, lvl: debug) and emit ZERO warn/error events under optional: true.
  for (const osErr of [10050, 10054]) {
    const down = await fakeDaemon(t, {
      unreachable: true,
      unreachableStderr: `Error: failed to connect to socket at C:\\Users\\test\\.codex\\app-server-control\\app-server-control.sock\n\nCaused by:\n    Операция на сокете обнаружила отключение сети. (os error ${osErr})\n`,
    });
    let caught = null;
    await runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' }, async () => {
      try {
        await openDaemon({ ...down.daemon, optional: true });
      } catch (error) {
        caught = error;
      }
    });
    assert.ok(caught instanceof DaemonUnavailableError && caught.message === NOT_RUNNING_MESSAGE);
  }
  const optionalEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 50 }).filter(e => e.comp === 'codex');
  assert.equal(optionalEvents.length, 0, `optional daemon_not_running for os error 10050/10054 must write 0 warn/error events on a healthy listing; saw ${JSON.stringify(optionalEvents)}`);

  // 2. inquire ATTEMPT_TIMEOUT on hanging openDaemon must log DAEMON_TIMEOUT (route_unverified), NOT ABORT_ERR (cancelled).
  const hang = await fakeDaemon(t, { silent: 'initialize' });
  let attemptTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      attemptTrace = currentTraceId();
      return inquire(attempt => openDaemon({ ...hang.daemon, signal: attempt.signal, timeoutMs: attempt.timeoutMs }), { attempts: 1, attemptMs: 120 });
    }),
  );
  const attemptEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: attemptTrace, limit: 50 })
    .filter(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.ok(attemptEvents.length >= 1, `expected daemon_open timeout event; saw ${JSON.stringify(attemptEvents)}`);
  assert.equal(attemptEvents[0].err_code, 'DAEMON_TIMEOUT');
  assert.equal(attemptEvents[0].reason, 'route_unverified');
  assert.equal(attemptEvents.some(e => e.reason === 'cancelled' || e.err_code === 'ABORT_ERR'), false);

  // 3. Call deadline on hanging daemon RPC logs BRIDGE_DEADLINE (deadline), NOT ABORT_ERR (cancelled).
  const slowRpc = await fakeDaemon(t, { silent: 'thread/list' });
  const conn = await openDaemon({ ...slowRpc.daemon });
  t.after(() => conn.close());
  const call = startCall({ deadlineMs: 120 });
  t.after(() => call.dispose());
  let deadlineTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      deadlineTrace = currentTraceId();
      return conn.request('thread/list', {}, { signal: call.signal, timeoutMs: 5_000 });
    }),
    { code: 'BRIDGE_DEADLINE' },
  );
  const deadlineEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: deadlineTrace, limit: 50 })
    .filter(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
  assert.ok(deadlineEvents.length >= 1);
  assert.equal(deadlineEvents[0].err_code, 'BRIDGE_DEADLINE');
  assert.equal(deadlineEvents[0].reason, 'deadline');
  assert.equal(deadlineEvents[0].detail, 'daemon_rpc_timeout');

  // 4. Mutating written RPC timeout must preserve reason: 'delivery_unconfirmed' and detail: 'daemon_rpc_timeout' (never clobbered by onFail).
  const hangWrite = await fakeDaemon(t, { silent: 'turn/start' });
  const writeConn = await openDaemon({ ...hangWrite.daemon });
  t.after(() => writeConn.close());
  let mutatingTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      mutatingTrace = currentTraceId();
      return writeConn.request('turn/start', { threadId: QUEUE_TARGET_ID }, { mutating: true, timeoutMs: 100 });
    }),
    error => error.deliveryUnknown === true && error.code === 'DAEMON_TIMEOUT',
  );
  const mutatingEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: mutatingTrace, limit: 50 })
    .filter(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
  assert.ok(mutatingEvents.length >= 1);
  assert.equal(mutatingEvents[0].wrote, true);
  assert.equal(mutatingEvents[0].reason, 'delivery_unconfirmed');
  assert.equal(mutatingEvents[0].detail, 'daemon_rpc_timeout');
});

test('R1-11: daemon openDaemon, request(), and queueToTerminalThread preserve BRIDGE_DEADLINE and BRIDGE_OUTPUT_BUSY', async t => {
  const makeBusy = () => Object.assign(new Error('Bridge server output is busy.'), {
    code: 'BRIDGE_OUTPUT_BUSY',
    reason: 'server_busy',
  });
  const makeDeadline = () => new CallDeadlineError({ phase: 'route', elapsedMs: 300, deadlineMs: 30_000 });

  // 1. Pre-aborted openDaemon and queueToTerminalThread preserve BRIDGE_DEADLINE and BRIDGE_OUTPUT_BUSY without starting a child.
  const queueSetup = await fakeQueue(t, { mode: 'ok' });
  for (const [label, reason, code, expectedReason] of [
    ['deadline', makeDeadline(), 'BRIDGE_DEADLINE', 'deadline'],
    ['busy', makeBusy(), 'BRIDGE_OUTPUT_BUSY', 'server_busy'],
  ]) {
    const ac = new AbortController();
    ac.abort(reason);
    await assert.rejects(
      () => openDaemon({ command: process.execPath, args: ['-e', 'process.exit(1)'], signal: ac.signal }),
      err => err.code === code && err.reason === expectedReason,
      `openDaemon pre-aborted ${label}`,
    );
    await assert.rejects(
      () => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'x', signal: ac.signal, ...queueSetup.queue }),
      err => err.code === code && err.reason === expectedReason && !err.deliveryUnknown,
      `queueToTerminalThread pre-aborted ${label}`,
    );
  }
  assert.equal(queueSetup.queueCalls().length, 0);

  // 2. Mid-flight BRIDGE_OUTPUT_BUSY on hanging openDaemon preserves BRIDGE_OUTPUT_BUSY (not ABORT_ERR).
  const hangOpen = await fakeDaemon(t, { silent: 'initialize' });
  const openAc = new AbortController();
  const openTimer = setTimeout(() => openAc.abort(makeBusy()), 80);
  t.after(() => clearTimeout(openTimer));
  await assert.rejects(
    () => openDaemon({ ...hangOpen.daemon, signal: openAc.signal, timeoutMs: 5_000 }),
    err => err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy',
  );

  // 3. Pre-aborted and mid-flight BRIDGE_OUTPUT_BUSY / BRIDGE_DEADLINE on connection.request() preserve code & reason.
  const slowRpc = await fakeDaemon(t, { silent: 'thread/list' });
  const conn = await openDaemon({ ...slowRpc.daemon });
  t.after(() => conn.close());

  const preBusy = new AbortController();
  preBusy.abort(makeBusy());
  await assert.rejects(
    () => conn.request('thread/list', {}, { signal: preBusy.signal }),
    err => err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy',
  );

  const preDeadline = new AbortController();
  preDeadline.abort(makeDeadline());
  await assert.rejects(
    () => conn.request('thread/list', {}, { signal: preDeadline.signal }),
    err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deadlineMs === 30_000,
  );

  const midBusy = new AbortController();
  const rpcTimer = setTimeout(() => midBusy.abort(makeBusy()), 80);
  t.after(() => clearTimeout(rpcTimer));
  await assert.rejects(
    () => conn.request('thread/list', {}, { signal: midBusy.signal, timeoutMs: 5_000 }),
    err => err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy',
  );
});

test('R5-P2-3: DAEMON_NOT_RUNNING_RE classifies Windows ERROR_PATH_NOT_FOUND (os error 3 / cannot find the path) as daemon_not_running', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const cases = [
    ['english + os error 3', 'Error: failed to connect to socket at C:\\Users\\test\\.codex\\app-server-control\\app-server-control.sock\n\nCaused by:\n    The system cannot find the path specified. (os error 3)\n'],
    ['english without os error code', 'failed to connect: The system cannot find the path specified.\n'],
    ['localized + os error 3', 'Error: failed to connect to socket\n\nCaused by:\n    Системе не удается найти указанный путь. (os error 3)\n'],
  ];
  for (const [label, unreachableStderr] of cases) {
    const down = await fakeDaemon(t, { unreachable: true, unreachableStderr });
    await assert.rejects(
      () => openDaemon({ ...down.daemon }),
      error => error instanceof DaemonUnavailableError && error.message === NOT_RUNNING_MESSAGE,
      `${label}: direct openDaemon must report NOT_RUNNING_MESSAGE`,
    );
    let caught = null;
    await runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' }, async () => {
      try {
        await openDaemon({ ...down.daemon, optional: true });
      } catch (error) {
        caught = error;
      }
    });
    assert.ok(caught instanceof DaemonUnavailableError && caught.message === NOT_RUNNING_MESSAGE,
      `${label}: optional openDaemon must report NOT_RUNNING_MESSAGE`);
  }
  const warnEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 50 }).filter(e => e.comp === 'codex');
  assert.equal(warnEvents.length, 0, `optional daemon_not_running for os error 3 must emit 0 warn/error events; saw ${JSON.stringify(warnEvents)}`);
});

test('R5-P2-4: listTerminalThreads deduplicates thread IDs across paginated thread/list responses and UUID casing', async () => {
  const uuidUpper = '01A13000-ABCD-7000-8000-0000000000AA';
  const uuidLower = uuidUpper.toLowerCase();
  const pages = new Map([
    [undefined, {
      data: [
        { id: uuidUpper, name: 'First UUID title', status: { type: 'idle' } },
        { id: 'opaque-1', name: 'Opaque 1 first', status: { type: 'active' } },
        { id: uuidLower, name: 'Duplicate UUID same page', status: { type: 'idle' } },
      ],
      nextCursor: 'page-2',
    }],
    ['page-2', {
      data: [
        { id: 'opaque-1', name: 'Opaque 1 duplicate', status: { type: 'active' } },
        { id: uuidLower, name: 'Duplicate UUID page 2', status: { type: 'idle' } },
        { id: 'opaque-2', name: 'Opaque 2', status: { type: 'idle' } },
        { id: 'opaque-3', name: 'Opaque 3', status: { type: 'notLoaded' } },
      ],
      nextCursor: 'page-3',
    }],
    ['page-3', {
      data: [
        { id: 'opaque-2', name: 'Opaque 2 duplicate', status: { type: 'idle' } },
        { id: 'opaque-4', name: 'Opaque 4', status: { type: 'idle' } },
      ],
      nextCursor: null,
    }],
  ]);
  const connection = {
    async request(method, params) {
      assert.equal(method, 'thread/list');
      return pages.get(params.cursor);
    },
  };

  const all = await listTerminalThreads(connection, { limit: 30 });
  assert.deepEqual(all.map(chat => chat.thread_id), [uuidLower, 'opaque-1', 'opaque-2', 'opaque-3', 'opaque-4']);
  assert.equal(all[0].title, 'First UUID title', 'first occurrence metadata must be preserved');
  assert.equal(all[1].title, 'Opaque 1 first', 'first occurrence metadata must be preserved across pages');

  // Duplicates must not consume limit slots before unique entries on later pages.
  const limited = await listTerminalThreads(connection, { limit: 3 });
  assert.deepEqual(limited.map(chat => chat.thread_id), [uuidLower, 'opaque-1', 'opaque-2']);
});

test('R7-1: child.stdout half-close after initialize rejects promptly as route_unavailable instead of hanging for 15 s', async t => {
  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  function mockSpawn(t, createChild) {
    const original = childProcess.spawn;
    const mock = t.mock.method(childProcess, 'spawn', (cmd, args, opts) =>
      cmd === 'mock-half-close-proxy' ? createChild(args, opts) : original(cmd, args, opts));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }

  function makeWsChild({ onThreadRead, endAfterInit = false, preOpenStderr = null, exitOnStdinEnd = null } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.stdinEnded = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.stdout.end();
        child.stdin.destroy();
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      }
      return true;
    };
    child.stdin.on('end', () => {
      child.stdinEnded = true;
      if (exitOnStdinEnd !== null && !child.killed) {
        child.killed = true;
        queueMicrotask(() => child.emit('close', exitOnStdinEnd, null));
      }
    });
    if (preOpenStderr !== null) {
      queueMicrotask(() => {
        child.stderr.end(preOpenStderr);
        child.stdout.end();
        // Wait longer than the 250 ms post-open grace timer to verify pre-open stdout end does not trigger it.
        setTimeout(() => { if (!child.killed) child.emit('close', 1, null); }, 320);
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
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'half-close-test' } }));
          if (endAfterInit) child.stdout.end();
        } else if (req.method === 'thread/read') {
          onThreadRead?.(child);
        }
      }
    });
    return child;
  }

  let nextChild;
  mockSpawn(t, () => nextChild());

  // 1. Proxy half-closes stdout after initialize and never exits on stdin end -> 250 ms grace timer rejects with route_unavailable + ABNORMAL_CLOSE.
  let stuckChild;
  nextChild = () => (stuckChild = makeWsChild({ onThreadRead: c => c.stdout.end() }));
  const stuckConn = await openDaemon({ command: 'mock-half-close-proxy', args: [] });
  t.after(() => stuckConn.close());
  const tStuck = performance.now();
  await assert.rejects(
    () => stuckConn.request('thread/read', { threadId: 't1' }, { timeoutMs: 15_000 }),
    err => err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE,
  );
  assert.ok(performance.now() - tStuck < 2_000, `half-closed stdout must reject promptly, not wait 15 s (took ${Math.round(performance.now() - tStuck)} ms)`);
  assert.equal(stuckChild.stdinEnded, true, 'stdout end must end child.stdin');

  // 2. Stdin-blocked proxy exits promptly with its real exit code (0 vs non-zero) when daemon ends child.stdin.
  nextChild = () => makeWsChild({ onThreadRead: c => c.stdout.end(), exitOnStdinEnd: 0 });
  const conn0 = await openDaemon({ command: 'mock-half-close-proxy', args: [] });
  t.after(() => conn0.close());
  const tZero = performance.now();
  await assert.rejects(
    () => conn0.request('thread/read', { threadId: 't1' }, { timeoutMs: 15_000 }),
    err => err instanceof DaemonUnavailableError && /disconnected/.test(err.message),
  );
  assert.ok(performance.now() - tZero < 200, `exit code 0 should deliver immediately via child.stdin.end() (took ${Math.round(performance.now() - tZero)} ms)`);

  nextChild = () => makeWsChild({ onThreadRead: c => c.stdout.end(), exitOnStdinEnd: 2 });
  const conn2 = await openDaemon({ command: 'mock-half-close-proxy', args: [] });
  t.after(() => conn2.close());
  const tTwo = performance.now();
  await assert.rejects(
    () => conn2.request('thread/read', { threadId: 't1' }, { timeoutMs: 15_000 }),
    err => err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE,
  );
  assert.ok(performance.now() - tTwo < 200, `exit code 2 should deliver immediately via child.stdin.end() (took ${Math.round(performance.now() - tTwo)} ms)`);

  // 3. Same-tick stdout.end() immediately after writing initialize reply still arms post-open half-close handling.
  nextChild = () => makeWsChild({ endAfterInit: true });
  const raceConn = await openDaemon({ command: 'mock-half-close-proxy', args: [] });
  t.after(() => raceConn.close());
  const tRace = performance.now();
  await assert.rejects(
    () => raceConn.request('thread/read', { threadId: 't1' }, { timeoutMs: 15_000 }),
    err => err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE,
  );
  assert.ok(performance.now() - tRace < 2_000);

  // 4. Pre-open stdout end does not trigger the post-open grace timer and preserves stderr classification in child.on('close').
  nextChild = () => makeWsChild({ preOpenStderr: 'failed to connect to socket (os error 10061)\n' });
  await assert.rejects(
    () => openDaemon({ command: 'mock-half-close-proxy', args: [], timeoutMs: 5_000 }),
    err => err instanceof DaemonUnavailableError && err.message === NOT_RUNNING_MESSAGE,
  );
});

test('R7-2: openDaemon tags HTTP 502 upgrade refusal as protocol_incompatible and annotates daemon_open span', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  for (const [status, expectedReason] of [['502 Bad Gateway', 'protocol_incompatible'], ['403 Forbidden', 'access_denied']]) {
    const script = path.join(fixture.root, `upgrade-${status.slice(0, 3)}.mjs`);
    fs.writeFileSync(script, `
process.stdin.once('data', () => {
  process.stdout.write('HTTP/1.1 ${status}\\r\\n\\r\\n', () => process.exit(0));
});
`);
    let trace;
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
        trace = currentTraceId();
        return openDaemon({ command: process.execPath, args: [script], timeoutMs: 2_000 });
      }),
      err => err.reason === expectedReason,
      status,
    );
    const events = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 });
    const openSpan = events.find(e => e.comp === 'codex' && e.phase === 'daemon_open');
    assert.ok(openSpan, `${status}: expected daemon_open span`);
    assert.equal(openSpan.reason, expectedReason, status);
    assert.equal(openSpan.detail, 'daemon_invalid_response', status);
  }
});

test('R7-3: optional daemon probes are bounded (auto route 6s/12s, list 6s/8s) while preserving fail-closed route_unverified', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const hang = await fakeDaemon(t, { silent: 'initialize' });

  // Register a live Desktop pipe so we prove auto route still fails closed instead of falling back on timeout.
  const sentDesktop = [];
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] } }));
      } else if (message.params?.tool === 'list_threads') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'desk-1', kind: 'codex' }] }) }] } }));
      } else {
        sentDesktop.push(message.params);
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [] } }));
      }
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe.pipePath, threadId: 'ctx-1' });

  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  async function driveToSettlement(promise, stepMs, maxSteps) {
    let settled = false;
    let outcome;
    promise.then(
      value => { settled = true; outcome = { ok: true, value }; },
      error => { settled = true; outcome = { ok: false, error }; },
    );
    const drain = async () => {
      for (let i = 0; i < 4 && !settled; i++) await new Promise(resolve => setImmediate(resolve));
    };
    await drain();
    for (let step = 0; step < maxSteps && !settled; step++) {
      now += stepMs;
      t.mock.timers.tick(stepMs);
      await drain();
    }
    assert.equal(settled, true, 'operation must settle within bounded virtual steps');
    return outcome;
  }

  // 1. resolveTerminalTarget with transport: 'auto' (optional: true) caps at 6 s attempt / 12 s budget and fails closed.
  const routeStart = now;
  let routeTrace;
  const routeOutcome = await driveToSettlement(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      routeTrace = currentTraceId();
      return codexProvider.deliver({
        target: { transport: 'auto' },
        route: { from: { kind: 'opencode', id: 'sender' }, to: { id: 'thr-1' } },
        who: { kind: 'opencode' },
        messageId: 'm-r7-3',
        message: 'hello',
        config: { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: '' }, daemon: hang.daemon },
      });
    }),
    2_000,
    10,
  );
  const routeElapsed = now - routeStart;
  assert.equal(routeOutcome.ok, false);
  assert.equal(routeOutcome.error.reason, 'route_unverified');
  assert.equal(routeElapsed, 12_000, `auto route optional daemon must stop at 12 s budget, not 45 s (elapsed ${routeElapsed} ms)`);
  assert.deepEqual(sentDesktop, [], 'timed-out daemon must fail closed and never fall back to Desktop');
  const routeOpenSpans = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: routeTrace, limit: 50 })
    .filter(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.equal(routeOpenSpans.length, 2, `expected 2 attempts of 6 s (got ${routeOpenSpans.length})`);
  assert.deepEqual(routeOpenSpans.map(s => s.budget_ms), [6_000, 6_000]);

  // 2. list() optional daemon probe caps at 6 s attempt / 8 s budget (not 45 s) and still returns Desktop chats.
  const listStart = now;
  let listTrace;
  const listOutcome = await driveToSettlement(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      listTrace = currentTraceId();
      return codexProvider.list({}, {}, { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: '' }, daemon: hang.daemon });
    }),
    2_000,
    10,
  );
  const listElapsed = now - listStart;
  assert.equal(listOutcome.ok, true);
  assert.deepEqual(listOutcome.value.conversations.map(c => c.id), ['desk-1']);
  assert.equal(listElapsed, 8_000, `list optional daemon must stop at 8 s budget, not 45 s (elapsed ${listElapsed} ms)`);
  const listOpenSpans = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: listTrace, limit: 50 })
    .filter(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.equal(listOpenSpans.length, 2, `expected 2 attempts (6 s + 2 s) within 8 s budget (got ${listOpenSpans.length})`);
  assert.deepEqual(listOpenSpans.map(s => s.budget_ms), [6_000, 2_000]);
});

test('R7-4: hasUnsafeNodeDebug checks supplied custom env in addition to process.env', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const setup = await fakeDaemon(t, { threads: [] });
  const queueSetup = await fakeQueue(t, { mode: 'ok' });

  let trace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      trace = currentTraceId();
      return openDaemon({ ...setup.daemon, env: { NODE_DEBUG: 'child_process' }, optional: true });
    }),
    err => err instanceof DaemonUnavailableError && err.terminalUnavailable === true && /Node debug tracing/.test(err.message),
  );
  const openSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.ok(openSpan, 'unsafe custom env must still record daemon_open error span even when optional: true');
  assert.equal(openSpan.detail, 'daemon_unsafe_debug');

  await assert.rejects(
    () => openDaemon({ ...setup.daemon, env: { NODE_DEBUG_NATIVE: '1' } }),
    err => err instanceof DaemonUnavailableError && err.terminalUnavailable === true && /Node debug tracing/.test(err.message),
  );
  await assert.rejects(
    () => queueToTerminalThread({ threadId: QUEUE_TARGET_ID, text: 'hi', ...queueSetup.queue, env: { NODE_DEBUG: 'http' } }),
    err => err instanceof DaemonUnavailableError && err.terminalUnavailable === true && /Node debug tracing/.test(err.message),
  );
  assert.equal(await readDaemonVersions({ command: process.execPath, args: ['-e', 'console.log("{}")'], env: { NODE_DEBUG: 'tls' } }), null);
  assert.deepEqual(setup.requests(), []);
  assert.deepEqual(queueSetup.queueCalls(), []);
});

test('R7-5: post-open ATTEMPT_TIMEOUT does not clobber with DaemonUnavailableError and initialize uses remaining open timeout', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  // 1. Post-open ATTEMPT_TIMEOUT on openDaemon's signal rejects pending RPC with plain Error DAEMON_TIMEOUT (NOT DaemonUnavailableError).
  const slowRead = await fakeDaemon(t, { threads: [], silent: 'thread/read' });
  const ac = new AbortController();
  let initTrace;
  const conn = await runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'send', app: 'codex' }, () => {
    initTrace = currentTraceId();
    return openDaemon({ ...slowRead.daemon, signal: ac.signal, timeoutMs: 2_500 });
  });
  t.after(() => conn.close());

  // Verify afterUpgrade passed remaining open timeout (<= 2500 ms, NOT default 15000 ms) to initialize.
  const initSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: initTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc' && e.detail === 'daemon_initialize');
  assert.ok(initSpan, 'expected daemon_initialize rpc span');
  assert.ok(initSpan.budget_ms > 0 && initSpan.budget_ms <= 2_500, `expected initialize budget_ms <= 2500, got ${initSpan.budget_ms}`);

  const pending = conn.request('thread/read', { threadId: 't1' }, { signal: ac.signal, timeoutMs: 60_000 });
  setTimeout(() => ac.abort(Object.assign(new Error('attempt timed out'), { code: 'ATTEMPT_TIMEOUT' })), 50);
  await assert.rejects(
    () => pending,
    err => !(err instanceof DaemonUnavailableError) && err.code === 'DAEMON_TIMEOUT' && /local request timeout/.test(err.message),
  );

  // 2. Pre-open ATTEMPT_TIMEOUT still rejects openDaemon with DaemonUnavailableError + DAEMON_TIMEOUT.
  const silentInit = await fakeDaemon(t, { silent: 'initialize' });
  const preAc = new AbortController();
  setTimeout(() => preAc.abort(Object.assign(new Error('attempt timed out'), { code: 'ATTEMPT_TIMEOUT' })), 50);
  await assert.rejects(
    () => openDaemon({ ...silentInit.daemon, signal: preAc.signal, timeoutMs: 5_000 }),
    err => err instanceof DaemonUnavailableError && err.code === 'DAEMON_TIMEOUT',
  );
});

test('R7-7: resolveTerminalTarget abort race closes proxy instead of leaking an unclosed child', async t => {
  const fixture = await nativeFixture(t);
  const pidFile = path.join(fixture.root, 'proxy.pid');
  const script = path.join(fixture.root, 'race-proxy.mjs');
  const threadId = randomUUID();
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { FrameDecoder } from ${JSON.stringify(new URL('../lib/providers/codex/ws-jsonrpc.mjs', import.meta.url).href)};
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
function frame(obj) {
  const b = Buffer.from(JSON.stringify(obj));
  const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
  return Buffer.concat([h, b]);
}
const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
let buf = Buffer.alloc(0), upgraded = false;
setInterval(() => {}, 1000);
process.stdin.on('data', chunk => {
  let data = chunk;
  if (!upgraded) {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    upgraded = true;
    const key = /Sec-WebSocket-Key: (.+)\\r\\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    process.stdout.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: Upgrade\\r\\nsec-websocket-accept: ' + accept + '\\r\\n\\r\\n');
    data = buf.subarray(end + 4);
    if (!data.length) return;
  }
  for (const ev of decoder.push(data)) {
    if (ev.type === 'close') process.exit(0);
    if (ev.type !== 'text') continue;
    const req = JSON.parse(ev.text);
    if (req.method === 'initialize') process.stdout.write(frame({ id: req.id, result: { userAgent: 'race-test' } }));
    else if (req.method === 'thread/read') process.stdout.write(frame({ id: req.id, result: { thread: { id: ${JSON.stringify(threadId)}, status: { type: 'idle' } } } }));
  }
});
`);

  const ac = new AbortController();
  const origPush = FrameDecoder.prototype.push;
  t.mock.method(FrameDecoder.prototype, 'push', function (chunk) {
    const events = origPush.call(this, chunk);
    if (events.some(e => e.type === 'text' && e.text.includes(threadId))) {
      // Abort in the exact tick thread/read resolves so deliver()'s finally runs before withDaemon's keep().
      ac.abort();
    }
    return events;
  });

  t.after(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (Number.isInteger(pid) && pid > 0) process.kill(pid);
    } catch {}
  });

  await assert.rejects(
    codexProvider.deliver({
      target: { transport: 'auto' },
      route: { from: { kind: 'opencode', id: 'sender' }, to: { id: threadId } },
      who: { kind: 'opencode' },
      messageId: 'm-race',
      message: 'hi',
      signal: ac.signal,
      config: { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: '' }, daemon: { command: process.execPath, args: [script] } },
    }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );

  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 50)); }
    catch { alive = false; }
  }
  assert.equal(alive, false, `aborted resolveTerminalTarget leaked live proxy PID ${pid}`);
});

test('R7-8: codexThreadId rejects non-plain metadata.thread, control characters, >512-byte IDs, and trims before UUID normalization', () => {
  const isCallerInvalid = err => err.reason === 'caller_invalid' && err.application === 'codex';

  // Non-plain-object metadata.thread values are rejected.
  for (const badThread of [null, 'thread-1', 42, [], new Date(), /re/]) {
    assert.throws(() => codexThreadId({ thread: badThread }), isCallerInvalid, `thread=${String(badThread)}`);
  }

  // Plain objects (including null-prototype) and explicit undefined metadata.thread work cleanly.
  assert.equal(codexThreadId({ thread: { id: 'plain-1' } }), 'plain-1');
  assert.equal(codexThreadId({ thread: Object.assign(Object.create(null), { id: 'null-proto-1' }) }), 'null-proto-1');
  assert.equal(codexThreadId({ thread: undefined, threadId: 'ok-1' }), 'ok-1');

  // Control characters (\r, \n, \0) in any candidate are rejected even if leading/trailing.
  for (const badId of ['id\nnext', 'id\rnext', 'id\0next', '\nleading', 'trailing\r']) {
    assert.throws(() => codexThreadId({ threadId: badId }), isCallerInvalid, JSON.stringify(badId));
  }

  // Whitespace is trimmed before UUID normalization and deduplication.
  const uuid = '01A13000-ABCD-7000-8000-000000000009';
  assert.equal(codexThreadId({ threadId: `  ${uuid}  `, codexThreadId: uuid.toLowerCase() }), uuid.toLowerCase());
  assert.equal(codexThreadId({ threadId: '  opaque-id  ', thread: { id: 'opaque-id' } }), 'opaque-id');

  // Over-512-byte IDs and lone surrogates map to caller_invalid (not untagged internal_error).
  assert.throws(() => codexThreadId({ threadId: 'a'.repeat(513) }), isCallerInvalid);
  assert.throws(() => codexThreadId({ threadId: 'bad-\uD800-id' }), isCallerInvalid);
});

test('R7-9: codexHome uses last-key case-insensitive CODEX_HOME on win32 and trims whitespace-only to default', () => {
  const homeDir = path.resolve('codex-home-fixture');
  const fallback = path.resolve(path.join(homeDir, '.codex'));
  const first = path.resolve('codex-first');
  const second = path.resolve('codex-second');

  // win32: case-insensitive, last-key wins, whitespace-only falls back to ~/.codex.
  assert.equal(codexHome({ homeDir, env: { codex_home: first }, platform: 'win32' }), first);
  assert.equal(codexHome({ homeDir, env: { codex_home: first, CODEX_HOME: second }, platform: 'win32' }), second);
  assert.equal(codexHome({ homeDir, env: { codex_home: first, CODEX_HOME: '   ' }, platform: 'win32' }), fallback);
  assert.equal(codexHome({ homeDir, env: { Codex_Home: `  ${second}  ` }, platform: 'win32' }), second);

  // Non-win32: exact CODEX_HOME only, whitespace-only falls back to ~/.codex.
  assert.equal(codexHome({ homeDir, env: { codex_home: first }, platform: 'darwin' }), fallback);
  assert.equal(codexHome({ homeDir, env: { CODEX_HOME: '   ' }, platform: 'darwin' }), fallback);
  assert.equal(codexHome({ homeDir, env: { CODEX_HOME: second }, platform: 'darwin' }), second);
});

test('R7-10: defaultFileProbe falls back to lstatSync + F_OK for Windows MSIX App Execution Aliases throwing EACCES', t => {
  const aliasDir = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps';
  const aliasExe = path.win32.join(aliasDir, 'codex.exe');
  const aliasCmd = path.win32.join(aliasDir, 'codex.cmd');
  const eacces = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  let mode = 'msix';
  t.mock.method(fs, 'statSync', target => {
    if (target === aliasExe || target === aliasCmd) {
      if (mode === 'enoent') throw enoent();
      throw eacces();
    }
    throw enoent();
  });
  t.mock.method(fs, 'lstatSync', target => {
    if (target === aliasExe || target === aliasCmd) {
      if (mode === 'msix' || mode === 'access-fail') return { isSymbolicLink: () => true, isDirectory: () => false };
      if (mode === 'dir-symlink') return { isSymbolicLink: () => true, isDirectory: () => true };
      if (mode === 'regular-eacces') return { isSymbolicLink: () => false, isDirectory: () => false };
    }
    throw enoent();
  });
  t.mock.method(fs, 'accessSync', (target, flag) => {
    if (mode === 'msix' && target === aliasExe && flag === fs.constants.F_OK) return;
    throw eacces();
  });

  // 1. MSIX .exe alias succeeds on win32.
  mode = 'msix';
  assert.equal(resolveCodexExecutable({ env: { PATH: aliasDir, LOCALAPPDATA: '', APPDATA: '' }, platform: 'win32' }), aliasExe);

  // 2. Non-win32 does not apply the MSIX EACCES fallback.
  assert.equal(resolveCodexExecutable({ env: { MULTI_AGENT_BRIDGE_CODEX_BIN: '/opt/codex.exe', PATH: '' }, platform: 'darwin' }), null);

  // 3. Non-.exe (codex.cmd) with EACCES is not treated as an MSIX .exe alias.
  assert.equal(resolveCodexExecutable({ env: { MULTI_AGENT_BRIDGE_CODEX_BIN: aliasCmd, PATH: '' }, platform: 'win32' }), null);

  // 4. Directory symlink, regular file EACCES, failed accessSync, and ENOENT all return null.
  for (const rejectMode of ['dir-symlink', 'regular-eacces', 'access-fail', 'enoent']) {
    mode = rejectMode;
    assert.equal(
      resolveCodexExecutable({ env: { PATH: aliasDir, LOCALAPPDATA: '', APPDATA: '' }, platform: 'win32' }),
      null,
      `mode=${rejectMode}`,
    );
  }
});

test('R9 C4-P1-1 & C4-P2-1/2/3/5: daemon stream cleanup, stdout data guards, typed stream errors, stdin error, queue abort killed, and immediate stdin close', async t => {
  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let nextChild;
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) =>
    cmd === 'mock-r9-daemon' ? nextChild(args, opts) : origSpawn(cmd, args, opts));
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  function makeChild({ onInit, throwOnWrite = null, emitOnInit = null } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = [];
    child.unrefCalled = false;
    child.unref = () => { child.unrefCalled = true; };
    child.kill = sig => { child.kills.push(sig); return true; };
    if (throwOnWrite) {
      child.stdin.write = () => { throw throwOnWrite; };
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
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          if (onInit) onInit(req, child, wsTextFrame);
          else child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r9-daemon' } }));
          if (emitOnInit) emitOnInit(child);
        }
      }
    });
    return child;
  }

  // 1. C4-P1-1: Sync write error during upgrade maps via launchError and destroys all 3 streams + unrefs child.
  for (const [errCode, check] of [
    ['EACCES', err => err.reason === 'access_denied'],
    ['EPIPE', err => err instanceof DaemonUnavailableError],
  ]) {
    let c;
    nextChild = () => (c = makeChild({ throwOnWrite: Object.assign(new Error(errCode), { code: errCode }) }));
    await assert.rejects(() => openDaemon({ command: 'mock-r9-daemon', args: [] }), check, errCode);
    assert.equal(c.stdin.destroyed, true);
    assert.equal(c.stdout.destroyed, true);
    assert.equal(c.stderr.destroyed, true);
    assert.equal(c.unrefCalled, true);
    assert.equal(c.kills.length, 1);
  }

  // 2. C4-P1-1: Mid-chunk close frame stops loop and skips trailing invalid frame; post-close stdout data is ignored.
  let cMid;
  nextChild = () => (cMid = makeChild({
    onInit(_req, child) {
      // Coalesced close frame (1000) followed immediately by an invalid binary frame (0x82, 0x00).
      child.stdout.write(Buffer.concat([Buffer.from([0x88, 2, 0x03, 0xe8]), Buffer.from([0x82, 0x00])]));
    },
  }));
  await assert.rejects(
    () => openDaemon({ command: 'mock-r9-daemon', args: [] }),
    err => err instanceof DaemonUnavailableError && /closed the connection/.test(err.message),
  );
  assert.doesNotThrow(() => cMid.stdout.emit('data', Buffer.from([0x82, 0x00])));

  // 3. C4-P2-1: Post-open child.stdin error triggers handleStdoutEnd() and fails pending RPC promptly instead of hanging.
  let cStdin;
  nextChild = () => (cStdin = makeChild());
  const connStdin = await openDaemon({ command: 'mock-r9-daemon', args: [] });
  t.after(() => connStdin.close());
  const pendingStdin = connStdin.request('thread/read', { threadId: 't-stdin' }, { timeoutMs: 15_000 });
  const tStdin = performance.now();
  cStdin.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
  await assert.rejects(
    () => pendingStdin,
    err => err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE,
  );
  assert.ok(performance.now() - tStdin < 1500, 'post-open stdin error must settle via 250 ms grace timer');

  // 4. C4-P2-2: stdout/stderr error handlers produce typed DaemonUnavailableError (pre-open) and failure+ABNORMAL_CLOSE (post-open).
  for (const streamName of ['stdout', 'stderr']) {
    let cPre;
    nextChild = () => {
      cPre = makeChild();
      queueMicrotask(() => cPre[streamName].emit('error', new Error(`${streamName} boom`)));
      return cPre;
    };
    await assert.rejects(
      () => openDaemon({ command: 'mock-r9-daemon', args: [] }),
      err => err instanceof DaemonUnavailableError && err.reason === 'route_unavailable',
      `pre-open ${streamName} error`,
    );

    let cPost;
    nextChild = () => (cPost = makeChild());
    const connPost = await openDaemon({ command: 'mock-r9-daemon', args: [] });
    t.after(() => connPost.close());
    const req = connPost.request('thread/read', { threadId: 't-err' }, { timeoutMs: 15_000 });
    cPost[streamName].emit('error', new Error(`${streamName} post boom`));
    await assert.rejects(
      () => req,
      err => !(err instanceof DaemonUnavailableError) && err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE,
      `post-open ${streamName} error`,
    );
  }

  // 5. C4-P2-3 & C4-P2-5: queueToTerminalThread aborts annotate killed: true + cli_killed/cli_timeout, and queue/versions close stdin immediately + check remainingMs(signal) <= 0.
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const targetId = randomUUID();
  const execStdinEnded = [];
  const origExecFile = childProcess.execFile;
  const mockExec = t.mock.method(childProcess, 'execFile', (file, args, opts, cb) => {
    if (file === 'mock-r9-exec') {
      const fake = new EventEmitter();
      fake.stdin = new PassThrough();
      const origEnd = fake.stdin.end.bind(fake.stdin);
      fake.stdin.end = (...endArgs) => {
        execStdinEnded.push(args[0]);
        return origEnd(...endArgs);
      };
      if (args[0] === 'queue') {
        opts.signal?.addEventListener('abort', () => {
          cb(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }), '', '');
        }, { once: true });
      } else {
        queueMicrotask(() => cb(null, JSON.stringify({ cliVersion: '1.2.3', appServerVersion: '1.2.3' }), ''));
      }
      return fake;
    }
    return origExecFile(file, args, opts, cb);
  });
  syncBuiltinESMExports();
  t.after(() => { mockExec.mock.restore(); syncBuiltinESMExports(); });

  // 5a. User abort -> killed: true, detail: 'cli_killed'.
  const cancelAc = new AbortController();
  let cancelTrace;
  const cancelPending = runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
    cancelTrace = currentTraceId();
    return queueToTerminalThread({ threadId: targetId, text: 'hi', command: 'mock-r9-exec', signal: cancelAc.signal });
  });
  setImmediate(() => cancelAc.abort());
  await assert.rejects(() => cancelPending, err => err.deliveryUnknown === true);
  const cancelSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: cancelTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'cli_exec');
  assert.equal(cancelSpan.killed, true);
  assert.equal(cancelSpan.detail, 'cli_killed');

  // 5b. BRIDGE_DEADLINE abort -> killed: true, detail: 'cli_timeout'.
  const deadlineCall = startCall({ deadlineMs: 10_000 });
  t.after(() => deadlineCall.dispose());
  let deadlineTrace;
  const deadlinePending = runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
    deadlineTrace = currentTraceId();
    return queueToTerminalThread({ threadId: targetId, text: 'hi', command: 'mock-r9-exec', signal: deadlineCall.signal });
  });
  setImmediate(() => deadlineCall.cancel(new CallDeadlineError(deadlineCall.signal)));
  await assert.rejects(() => deadlinePending, err => err.deliveryUnknown === true);
  const deadlineSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: deadlineTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'cli_exec');
  assert.equal(deadlineSpan.killed, true);
  assert.equal(deadlineSpan.detail, 'cli_timeout');

  // 5c. readDaemonVersions closes stdin immediately and returns null without spawning when remainingMs(signal) <= 0.
  const ver = await readDaemonVersions({ command: 'mock-r9-exec', args: ['version'] });
  assert.deepEqual(ver, { cli: '1.2.3', server: '1.2.3' });
  assert.equal(execStdinEnded.includes('queue'), true, 'queueToTerminalThread must end child.stdin immediately');
  assert.equal(execStdinEnded.includes('version'), true, 'readDaemonVersions must end child.stdin immediately');

  let fakeNow = 90_000;
  t.mock.method(performance, 'now', () => fakeNow);
  const expiredVerCall = startCall({ deadlineMs: 100, startedAt: fakeNow });
  t.after(() => expiredVerCall.dispose());
  fakeNow += 200; // monotonic deadline elapsed before timer fires
  assert.equal(expiredVerCall.signal.aborted, false);
  const countBefore = execStdinEnded.length;
  const skippedVer = await readDaemonVersions({ command: 'mock-r9-exec', args: ['version'], signal: expiredVerCall.signal });
  assert.equal(skippedVer, null, 'readDaemonVersions must return null immediately when remainingMs(signal) <= 0');
  assert.equal(execStdinEnded.length, countBefore, 'expired readDaemonVersions must not spawn a child');
});

test('R10 C4-P1-1, P1-2, P1-3, P2-1 & P2-4: daemon closed-request fallback, exit-with-open-stdio grace, Windows case-insensitive env merge, summarize fallback, and spawn-error killTimer guard', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let nextChild;
  const spawnedEnvs = [];
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd === 'mock-r10-daemon') {
      spawnedEnvs.push(opts?.env);
      return nextChild(args, opts);
    }
    return origSpawn(cmd, args, opts);
  });
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  function makeChild({ onUpgrade, onInit } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kills = [];
    child.unref = () => {};
    child.kill = sig => { child.kills.push(sig); return true; };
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
        if (onUpgrade) {
          onUpgrade(child, accept);
          return;
        }
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        if (req.method === 'initialize') {
          if (onInit) onInit(req, child, wsTextFrame);
          else child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r10-daemon' } }));
        }
      }
    });
    return child;
  }

  // 1. C4-P1-1: request() on closed/ended stream before closeCause is set returns ABNORMAL_CLOSE post-open (with err_code span) and DaemonUnavailableError pre-open.
  let cPostClosed;
  nextChild = () => (cPostClosed = makeChild());
  const connPost = await openDaemon({ command: 'mock-r10-daemon', args: [] });
  t.after(() => connPost.close());
  cPostClosed.stdout.end(); // triggers stdoutEnded = true and 250 ms grace timer, while closeCause is still undefined
  let postTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
      postTrace = currentTraceId();
      return connPost.request('thread/read', { threadId: 't-eof' });
    }),
    err => err.code === ABNORMAL_CLOSE && err.reason === 'route_unavailable',
  );
  const postSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: postTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
  assert.equal(postSpan.err_code, ABNORMAL_CLOSE);
  assert.equal(postSpan.reason, 'route_unavailable');

  // Pre-open: stdin ended before upgrade completes so afterUpgrade()'s initialize request sees stdin.writableEnded with opened === false and closeCause === undefined.
  nextChild = () => makeChild({
    onUpgrade(child, accept) {
      child.stdin.end();
      child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    },
  });
  await assert.rejects(
    () => openDaemon({ command: 'mock-r10-daemon', args: [] }),
    err => err instanceof DaemonUnavailableError && err.reason === 'route_unavailable',
  );

  // 2. C4-P1-2: child 'exit' with open stdout/stderr (no stdout.end or close) settles via 250 ms grace timer preserving exitCode classification.
  // 2a. Pre-open exit(1) with daemon_not_running stderr -> NOT_RUNNING_MESSAGE + exit_code: 1.
  let cPreExit;
  nextChild = () => (cPreExit = makeChild({
    onUpgrade(child) {
      child.stderr.write('failed to connect to socket (os error 10061)\n');
      child.exitCode = 1;
      child.emit('exit', 1, null);
    },
  }));
  let preExitTrace;
  const tPreExit = performance.now();
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' }, () => {
      preExitTrace = currentTraceId();
      return openDaemon({ command: 'mock-r10-daemon', args: [], timeoutMs: 8_000 });
    }),
    err => err instanceof DaemonUnavailableError && err.message === NOT_RUNNING_MESSAGE,
  );
  assert.ok(performance.now() - tPreExit < 1500, 'pre-open exit with open stdio must settle via 250 ms grace timer');
  const preExitSpan = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: preExitTrace, limit: 50 })
    .find(e => e.comp === 'codex' && e.phase === 'daemon_open');
  assert.equal(preExitSpan.exit_code, 1);
  assert.equal(cPreExit.stdin.writableEnded, true);

  // 2b. Post-open exit(0), exit(1)+denied stderr, and exit(2) with open stdio -> failPostOpenClose(code).
  for (const [label, exitCode, stderrText, check] of [
    ['clean exit 0', 0, '', err => err instanceof DaemonUnavailableError && /proxy disconnected/.test(err.message)],
    ['permission denied stderr', 1, 'Access is denied. (os error 5)\n', err => err.reason === 'access_denied'],
    ['abnormal exit 2', 2, '', err => !(err instanceof DaemonUnavailableError) && err.code === ABNORMAL_CLOSE && err.reason === 'route_unavailable'],
  ]) {
    let cExit;
    nextChild = () => (cExit = makeChild());
    const conn = await openDaemon({ command: 'mock-r10-daemon', args: [] });
    t.after(() => conn.close());
    const pending = conn.request('thread/read', { threadId: 't-exit' }, { timeoutMs: 15_000 });
    const started = performance.now();
    if (stderrText) cExit.stderr.write(stderrText);
    cExit.exitCode = exitCode;
    cExit.emit('exit', exitCode, null);
    await assert.rejects(() => pending, check, label);
    assert.ok(performance.now() - started < 1500, `${label}: must settle via 250 ms grace timer`);
  }

  // 3. C4-P2-1: summarize() falls back to preview when name is whitespace-only or non-string, and yields '' when preview is also non-string.
  const connection = {
    async request() {
      return {
        data: [
          { id: 'ws-name', name: '   \t\n ', preview: 'From preview', status: { type: 'idle' } },
          { id: 'obj-name', name: { bad: true }, preview: 'Object fallback', status: { type: 'idle' } },
          { id: 'non-string-both', name: 42, preview: { bad: true }, status: { type: 'active' } },
          { id: 'real-name', name: '  Real Name  ', preview: 'Ignored preview', status: { type: 'idle' } },
        ],
      };
    },
  };
  const listed = await listTerminalThreads(connection, { limit: 10 });
  assert.deepEqual(listed.map(row => [row.thread_id, row.title]), [
    ['ws-name', 'From preview'],
    ['obj-name', 'Object fallback'],
    ['non-string-both', ''],
    ['real-name', 'Real Name'],
  ]);

  // 4. C4-P1-3: On Windows, mergeChildEnv removes case-differing keys from process.env across openDaemon, queueToTerminalThread, and readDaemonVersions.
  if (process.platform === 'win32') {
    const prevMixed = process.env.R10_Mixed_Case_Key;
    process.env.R10_Mixed_Case_Key = 'from-process';
    t.after(() => {
      if (prevMixed === undefined) delete process.env.R10_Mixed_Case_Key;
      else process.env.R10_Mixed_Case_Key = prevMixed;
    });

    spawnedEnvs.length = 0;
    nextChild = () => makeChild();
    const envConn = await openDaemon({
      command: 'mock-r10-daemon',
      args: [],
      env: { r10_mixed_case_key: 'first-override', R10_MIXED_CASE_KEY: 'final-override' },
    });
    envConn.close();
    const daemonEnv = spawnedEnvs[0];
    const daemonKeys = Object.keys(daemonEnv).filter(k => k.toUpperCase() === 'R10_MIXED_CASE_KEY');
    assert.deepEqual(daemonKeys, ['R10_MIXED_CASE_KEY']);
    assert.equal(daemonEnv.R10_MIXED_CASE_KEY, 'final-override');

    const execEnvs = [];
    const origExecFile = childProcess.execFile;
    const mockExec = t.mock.method(childProcess, 'execFile', (file, args, opts, cb) => {
      if (file === 'mock-r10-exec') {
        execEnvs.push({ cmd: args[0], env: opts?.env });
        const fake = new EventEmitter();
        fake.stdin = new PassThrough();
        if (args[0] === 'queue') {
          const tid = args[args.indexOf('--thread') + 1];
          queueMicrotask(() => cb(null, `Queued message q-r10 for thread ${tid}.\n`, ''));
        } else {
          queueMicrotask(() => cb(null, JSON.stringify({ cliVersion: '1.0.0', appServerVersion: '1.0.0' }), ''));
        }
        return fake;
      }
      return origExecFile(file, args, opts, cb);
    });
    syncBuiltinESMExports();
    t.after(() => { mockExec.mock.restore(); syncBuiltinESMExports(); });

    const qId = randomUUID();
    await queueToTerminalThread({
      threadId: qId,
      text: 'hi',
      command: 'mock-r10-exec',
      env: { r10_mixed_case_key: 'queue-first', R10_MIXED_CASE_KEY: 'queue-final' },
    });
    await readDaemonVersions({
      command: 'mock-r10-exec',
      args: ['version'],
      env: { r10_mixed_case_key: 'ver-first', R10_MIXED_CASE_KEY: 'ver-final' },
    });
    assert.equal(execEnvs.length, 2);
    for (const [entry, expected] of [[execEnvs[0], 'queue-final'], [execEnvs[1], 'ver-final']]) {
      const keys = Object.keys(entry.env).filter(k => k.toUpperCase() === 'R10_MIXED_CASE_KEY');
      assert.deepEqual(keys, ['R10_MIXED_CASE_KEY'], entry.cmd);
      assert.equal(entry.env.R10_MIXED_CASE_KEY, expected, entry.cmd);
    }
  }

  // 5. C4-P2-4: child 'error' sets childExited = true and clears killTimer without arming a 1500 ms SIGKILL escalation timer.
  await t.test('child error never arms SIGKILL escalation timer', async sub => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const scheduled = [];
    const realSetTimeout = globalThis.setTimeout;
    sub.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
      scheduled.push(ms);
      return realSetTimeout(fn, ms, ...rest);
    });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      nextChild = () => {
        const child = makeChild();
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return child;
      };
      await assert.rejects(() => openDaemon({ command: 'mock-r10-daemon', args: [] }), err => err instanceof DaemonUnavailableError);
      assert.equal(scheduled.includes(1500), false, `spawn error must not arm 1500 ms SIGKILL timer; saw ${JSON.stringify(scheduled)}`);
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
    }
  });
});

test('R12 C4-P2-1: postOpenCloseError classifies clean exit(0) and permission-denied stderr consistently across request() pre-write fallback and failPostOpenClose', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let nextChild;
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) =>
    cmd === 'mock-r12-daemon' ? nextChild(args, opts) : origSpawn(cmd, args, opts));
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  function makeChild() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.unref = () => {};
    child.kill = () => true;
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
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r12-daemon' } }));
        }
      }
    });
    return child;
  }

  // 1. Pre-write fallback in request() after clean exit(0) (both child.exitCode=0 and exitedCode=0 only)
  //    returns DaemonUnavailableError without ABNORMAL_CLOSE.
  for (const [label, setExitCodeProp] of [['child.exitCode=0', true], ['exitedCode=0 only', false]]) {
    let c;
    nextChild = () => (c = makeChild());
    const conn = await openDaemon({ command: 'mock-r12-daemon', args: [] });
    t.after(() => conn.close());
    if (setExitCodeProp) c.exitCode = 0;
    c.emit('exit', 0, null); // ends stdin + starts 250 ms grace timer; closeCause is still undefined
    let trace;
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
        trace = currentTraceId();
        return conn.request('thread/read', { threadId: 't-clean-0' });
      }),
      err => err instanceof DaemonUnavailableError && /proxy disconnected/.test(err.message) && err.code === undefined,
      label,
    );
    const span = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 })
      .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
    assert.equal(span.reason, 'route_unavailable', label);
    assert.equal(span.err_code, undefined, label);
  }

  // 2. Pre-write fallback in request() when stderr contains permission denied returns access_denied
  //    (both after stdout.end() and even if exit(0) was recorded).
  for (const [label, stderrText, emitCleanExit] of [
    ['stdout.end + permission denied', 'permission denied\n', false],
    ['exit(0) + Access is denied', 'Access is denied. (os error 5)\n', true],
  ]) {
    let c;
    nextChild = () => (c = makeChild());
    const conn = await openDaemon({ command: 'mock-r12-daemon', args: [] });
    t.after(() => conn.close());
    c.stderr.write(stderrText);
    if (emitCleanExit) {
      c.exitCode = 0;
      c.emit('exit', 0, null);
    } else {
      c.stdout.end();
    }
    let trace;
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
        trace = currentTraceId();
        return conn.request('thread/read', { threadId: 't-denied' });
      }),
      err => !(err instanceof DaemonUnavailableError) && err.reason === 'access_denied' && err.code === undefined,
      label,
    );
    const span = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 })
      .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
    assert.equal(span.reason, 'access_denied', label);
  }

  // 3. failPostOpenClose(code) on child 'close' matches: exit(0) -> DaemonUnavailableError,
  //    permission denied + exit(0) -> access_denied, exit(1) -> ABNORMAL_CLOSE.
  for (const [label, closeCode, stderrText, check] of [
    ['close(0) clean', 0, '', err => err instanceof DaemonUnavailableError && /proxy disconnected/.test(err.message)],
    ['close(0) with permission denied', 0, 'permission denied (os error 13)\n', err => err.reason === 'access_denied' && err.code === undefined],
    ['close(1) abnormal', 1, '', err => !(err instanceof DaemonUnavailableError) && err.reason === 'route_unavailable' && err.code === ABNORMAL_CLOSE],
  ]) {
    let c;
    nextChild = () => (c = makeChild());
    const conn = await openDaemon({ command: 'mock-r12-daemon', args: [] });
    t.after(() => conn.close());
    const pending = conn.request('thread/read', { threadId: 't-close' }, { timeoutMs: 15_000 });
    if (stderrText) c.stderr.write(stderrText);
    c.emit('close', closeCode, null);
    await assert.rejects(() => pending, check, label);
  }
});

test('R13 C4-P1-2: openDaemon and request() resolve stopped signals consistently, skip binding timers, ceil delays, and isolate kept connections', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  function wsTextFrame(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
    return Buffer.concat([h, b]);
  }

  let nextChild;
  const origSpawn = childProcess.spawn;
  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) =>
    cmd === 'mock-r13-daemon' ? nextChild(args, opts) : origSpawn(cmd, args, opts));
  syncBuiltinESMExports();
  t.after(() => { mockSpawn.mock.restore(); syncBuiltinESMExports(); });

  function makeChild({ onUpgrade, onRpc, silentUpgrade = false, silentInit = false, silentRead = false, silentTurn = false } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.unref = () => {};
    child.killed = false;
    child.kill = () => { child.killed = true; child.exitCode = 0; return true; };
    const written = [];
    const methods = [];
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      written.push(chunk);
      if (silentUpgrade) return;
      let data = chunk;
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        onUpgrade?.();
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.subarray(0, end).toString('latin1'))[1].trim();
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        data = buf.subarray(end + 4);
        if (!data.length) return;
      }
      for (const ev of decoder.push(data)) {
        if (ev.type !== 'text') continue;
        const req = JSON.parse(ev.text);
        methods.push(req.method);
        onRpc?.(req, child);
        if (req.method === 'initialize' && !silentInit) {
          child.stdout.write(wsTextFrame({ id: req.id, result: { userAgent: 'r13-daemon' } }));
        } else if (req.method === 'thread/read' && !silentRead) {
          child.stdout.write(wsTextFrame({ id: req.id, result: { thread: { id: req.params.threadId, status: { type: 'idle' } } } }));
        } else if (req.method === 'turn/start' && !silentTurn) {
          child.stdout.write(wsTextFrame({ id: req.id, result: { turn: { id: 'turn-r13' } } }));
        }
      }
    });
    return { child, written, methods };
  }

  // 1. Post-spawn monotonically expired BRIDGE_DEADLINE and ATTEMPT_TIMEOUT abort before arming connectTimer or writing WS upgrade.
  await t.test('post-spawn expired signal skips connectTimer and WS upgrade write', async sub => {
    let fakeNow = 10_000;
    sub.mock.method(performance, 'now', () => fakeNow);

    const captured = [];
    let capture = false;
    sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (capture) captured.push(delay);
      return realSetTimeout(fn, delay, ...rest);
    });

    // 1a. BRIDGE_DEADLINE expires synchronously inside spawn().
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');
    let spawned;
    nextChild = () => {
      fakeNow += 600;
      spawned = makeChild();
      return spawned.child;
    };
    let trace;
    capture = true;
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' }, () => {
        trace = currentTraceId();
        return openDaemon({ command: 'mock-r13-daemon', args: [], signal: call.signal, timeoutMs: 5_000 });
      }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    capture = false;
    assert.equal(spawned.written.length, 0, 'expired post-spawn BRIDGE_DEADLINE must not write WS upgrade');
    assert.equal(spawned.child.killed, true);
    assert.equal(captured.includes(5_000), false, 'expired post-spawn signal must not arm connectTimer');
    const openEv = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 })
      .find(e => e.comp === 'codex' && e.phase === 'daemon_open');
    assert.equal(openEv?.err_code, 'BRIDGE_DEADLINE');
    assert.equal(openEv?.reason, 'deadline');

    // 1b. Non-binding ATTEMPT_TIMEOUT expires synchronously inside spawn() -> DaemonUnavailableError with code DAEMON_TIMEOUT.
    fakeNow = 20_000;
    const wideCall = startCall({ deadlineMs: 30_000, startedAt: fakeNow });
    sub.after(() => wideCall.dispose());
    let attemptErr = null;
    await inquire(async attempt => {
      nextChild = () => {
        fakeNow += 1_500; // past 1 s attempt, inside 30 s wideCall
        spawned = makeChild();
        return spawned.child;
      };
      try {
        return await openDaemon({ command: 'mock-r13-daemon', args: [], signal: attempt.signal, timeoutMs: 5_000 });
      } catch (err) {
        attemptErr = err;
        throw err;
      }
    }, { signal: wideCall.signal, attempts: 1, attemptMs: 1_000 }).catch(() => {});
    assert.ok(attemptErr instanceof DaemonUnavailableError && attemptErr.code === 'DAEMON_TIMEOUT');
    assert.equal(spawned.written.length, 0, 'expired post-spawn ATTEMPT_TIMEOUT must not write WS upgrade');
  });

  // 2. Monotonically expired signal right after initialize response prevents notify('initialized', {}) in afterUpgrade().
  await t.test('afterUpgrade checks stopped signal before sending initialized notification', async sub => {
    let fakeNow = 30_000;
    sub.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');

    let spawned;
    nextChild = () => {
      spawned = makeChild({
        onRpc(req) {
          if (req.method === 'initialize') fakeNow += 600;
        },
      });
      return spawned.child;
    };
    await assert.rejects(
      openDaemon({ command: 'mock-r13-daemon', args: [], signal: call.signal, timeoutMs: 5_000 }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
    assert.equal(spawned.methods.includes('initialized'), false, 'must not send initialized after signal expires');
    assert.equal(spawned.child.killed, true);
  });

  // 3. Binding signal skips both connectTimer and pre-open initialize timer, letting BRIDGE_DEADLINE win without competition.
  await t.test('binding signal skips competing connectTimer and pre-open initialize timer', async sub => {
    let fakeNow = 40_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 80, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');

    const daemonTimers = [];
    let capture = false;
    sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (capture) daemonTimers.push(delay);
      return realSetTimeout(fn, delay, ...rest);
    });

    nextChild = () => makeChild({
      silentInit: true,
      onUpgrade() { fakeNow += 0.5; },
    }).child;

    fakeNow = 40_000.7; // inquire sees rem = 79.3 ms
    await assert.rejects(
      inquire(async attempt => {
        capture = true;
        const p = openDaemon({ command: 'mock-r13-daemon', args: [], signal: attempt.signal, timeoutMs: attempt.timeoutMs });
        p.finally(() => { capture = false; }).catch(() => {});
        return p;
      }, { signal: call.signal, attempts: 1, attemptMs: 5_000 }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    assert.deepEqual(daemonTimers, [], `binding signal must not arm connectTimer or initialize timer; saw ${JSON.stringify(daemonTimers)}`);
  });

  // 4. Non-binding timers ceil fractional limits and check expired signals first when firing late (including post-open mutating delivery_unconfirmed).
  await t.test('non-binding request timer ceils fractional limit and checks stopped signal first', async sub => {
    let fakeNow = 50_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    const captured = [];
    let capture = false;
    sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (capture) {
        const handle = { cancelled: false, fn, delay };
        captured.push(handle);
        return handle;
      }
      return realSetTimeout(fn, delay, ...rest);
    });
    sub.mock.method(globalThis, 'clearTimeout', handle => {
      if (handle && typeof handle === 'object' && 'cancelled' in handle) {
        handle.cancelled = true;
        return;
      }
      return realClearTimeout(handle);
    });

    // 4a. Ceiled fractional request limit (80.3 -> 81) and late-firing timer yields to expired BRIDGE_DEADLINE with delivery_unconfirmed.
    nextChild = () => makeChild({ silentTurn: true }).child;
    const conn = await openDaemon({ command: 'mock-r13-daemon', args: [] });
    sub.after(() => conn.close());

    const call = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'dispatch');

    captured.length = 0;
    capture = true;
    let trace;
    const pending = runWithDiagContext(
      { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' },
      () => {
        trace = currentTraceId();
        return conn.request('turn/start', { threadId: 't-mut' }, { mutating: true, signal: call.signal, timeoutMs: 80.3 });
      },
    );
    capture = false;
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, 81, 'request timer must ceil fractional limit 80.3 to 81');

    fakeNow += 12_000; // pass 10 s call deadline before timer fires
    captured[0].fn();
    await assert.rejects(
      pending,
      err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === true,
    );
    const rpcEv = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 })
      .find(e => e.comp === 'codex' && e.phase === 'daemon_rpc');
    assert.equal(rpcEv?.err_code, 'BRIDGE_DEADLINE');
    assert.equal(rpcEv?.reason, 'delivery_unconfirmed');
    assert.equal(rpcEv?.wrote, true);

    // 4b. Late-firing connectTimer yields to monotonically expired BRIDGE_DEADLINE.
    fakeNow = 70_000.0;
    const openCall = startCall({ deadlineMs: 500, startedAt: fakeNow });
    sub.after(() => openCall.dispose());
    setCallPhase(openCall.signal, 'route');
    nextChild = () => makeChild({ silentUpgrade: true }).child;
    captured.length = 0;
    capture = true;
    const openPending = openDaemon({ command: 'mock-r13-daemon', args: [], signal: openCall.signal, timeoutMs: 200.2 });
    capture = false;
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, 201);
    fakeNow += 600; // pass openCall 500 ms deadline before connectTimer runs
    captured[0].fn();
    await assert.rejects(
      openPending,
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
  });

  // 5. Post-open requests on a kept connection are NOT poisoned by a disposed routing attempt.signal.
  await t.test('post-open requests on kept connection ignore disposed routing attempt.signal', async sub => {
    let fakeNow = 90_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    const outerCall = startCall({ deadlineMs: 30_000, startedAt: fakeNow });
    sub.after(() => outerCall.dispose());

    nextChild = () => makeChild().child;
    let routingAttemptSignal;
    const keptConn = await inquire(async attempt => {
      routingAttemptSignal = attempt.signal;
      return openDaemon({ command: 'mock-r13-daemon', args: [], signal: attempt.signal, timeoutMs: attempt.timeoutMs });
    }, { signal: outerCall.signal, attempts: 1, attemptMs: 500 });
    sub.after(() => keptConn.close());

    // Advance clock past the disposed routing attempt's 500 ms deadline (attempt.signal is not aborted, but remainingMs <= 0).
    fakeNow += 1_000;
    assert.ok(remainingMs(routingAttemptSignal) <= 0);
    assert.equal(routingAttemptSignal.aborted, false);

    // Both a call with no requestSignal and a call with outerCall.signal must succeed cleanly.
    const r1 = await keptConn.request('thread/read', { threadId: 't-kept-1' });
    assert.equal(r1.thread.id, 't-kept-1');
    const r2 = await keptConn.request('thread/read', { threadId: 't-kept-2' }, { signal: outerCall.signal, timeoutMs: 5_000 });
    assert.equal(r2.thread.id, 't-kept-2');
  });
});
