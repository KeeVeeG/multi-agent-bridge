import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import {
  defaultStateDir, createSession, getSession, loadSession, readSession, updateSession,
  recordMessage, finishMessage, getMessages, withStateLock, withStateLockAsync, allocateOrder, retryableFailure,
} from '../lib/store.mjs';
import * as calls from '../lib/call-store.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { readBoundedJson, replaceTextSync, syncParentDirSync } from '../lib/state-files.mjs';
import { isLocalAbsolutePath, pinnedPowerShellPath, scrubChildEnv } from '../lib/child-env.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { formatSenderLabel, truncateEscaped } from '../lib/peer-framing.mjs';
import { defaultStatePath, ensureStateDirectory, stateDirectoryPrivacyWarning, stateDirectoryWarning } from '../lib/state-directory.mjs';
import { nativeFixture as fixture } from './native-helpers.mjs';

test('both Windows desktop packages use the same home-based state directory', async t => {
  const setup = await fixture(t);
  const homeDir = path.join(setup.root, 'user-home');
  const codex = defaultStateDir({ homeDir, env: { LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local', 'Packages', 'OpenAI.Codex', 'LocalCache', 'Local') } });
  const claude = defaultStateDir({ homeDir, env: { LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local', 'Packages', 'Claude', 'LocalCache', 'Local') } });
  assert.equal(codex, claude);
  assert.equal(codex, path.join(homeDir, '.local', 'share', 'multi-agent-bridge'));
  const override = path.join(setup.root, 'explicit-shared-state');
  assert.equal(defaultStateDir({ homeDir, env: { LOCALAPPDATA: 'ignored', MULTI_AGENT_BRIDGE_STATE_DIR: override } }), override);
});

test('default shared state location is independent of the project working directory', async t => {
  const setup = await fixture(t);
  const otherCwd = path.join(setup.root, 'another-project');
  fs.mkdirSync(otherCwd);
  const homeDir = path.join(setup.root, 'user-home');
  const moduleUrl = new URL('../lib/store.mjs', import.meta.url).href;
  const script = `import { defaultStateDir } from ${JSON.stringify(moduleUrl)}; process.stdout.write(defaultStateDir({ homeDir: process.argv[1], env: {} }));`;
  for (const cwd of [setup.cwd, otherCwd]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, homeDir], { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, defaultStateDir({ homeDir, env: {} }));
  }
});

test('fresh sessions have independent message histories in the same project', async t => {
  const setup = await fixture(t);
  const first = createSession({ ...setup, threadId: 'chat-one' });
  const second = createSession({ ...setup, threadId: 'chat-two' });
  assert.notEqual(first.key, second.key);
  assert.equal(first.cwd, second.cwd);
  assert.deepEqual(Object.keys(readSession(first)).sort(), [
    'schemaVersion', 'key', 'threadId', 'cwd', 'createdAt', 'desktop', 'messages',
  ].sort());
  assert.equal(readSession(first).desktop, null);
  const sent = recordMessage(first, { direction: 'to_claude', message: 'This is just information.' });
  assert.equal(sent.created, true);
  assert.equal(sent.message.status, 'sending');
  assert.deepEqual(getMessages(second), []);
  assert.throws(() => finishMessage(second, sent.message.id, { status: 'submitted' }), /does not belong/);
  assert.equal(getSession({ stateDir: setup.stateDir, threadId: 'chat-one' }).key, first.key);
  assert.equal(loadSession({ stateDir: setup.stateDir, sessionKey: second.key }).threadId, 'chat-two');
  assert.equal(getSession({ stateDir: setup.stateDir, threadId: 'unknown' }), null);
});

test('both directions allow multiple messages without deadlines or a required reply', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'asynchronous' });
  for (const [id, direction] of [['one', 'to_claude'], ['two', 'to_claude'], ['three', 'to_codex'], ['four', 'to_codex']]) {
    const result = recordMessage(session, { id, direction, message: `Informational message ${id}.` });
    assert.equal(result.created, true);
    assert.equal(result.message.direction, direction);
    assert.equal(result.message.status, 'sending');
    assert.equal('deadlineAt' in result.message, false);
    assert.equal('timeoutSeconds' in result.message, false);
    assert.equal('reply' in result.message, false);
  }
  updateSession(session, state => { state.messages.one.createdAt = 1; });
  assert.equal(getMessages(session).length, 4);
  assert.equal(getMessages(session).find(item => item.id === 'one').status, 'sending', 'a wall-clock timestamp does not prove a live attempt was abandoned');
  assert.equal('activeRequestId' in readSession(session), false);
});

test('same message ID is idempotent after uncertain outcomes and rejects changed content or direction', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'idempotent' });
  const input = { id: 'stable-id', direction: 'to_claude', message: 'Update received.' };
  const first = recordMessage(session, input);
  assert.equal(first.created, true);
  assert.deepEqual(recordMessage(session, input), { ...first, created: false });
  finishMessage(session, input.id, { status: 'uncertain', error: { message: 'Connection closed.', deliveryUnknown: true } });
  const repeated = recordMessage(session, input);
  assert.equal(repeated.created, false);
  assert.equal(repeated.message.status, 'uncertain');
  for (const changed of [
    { ...input, message: 'Different body.' }, { ...input, direction: 'to_codex' },
  ]) assert.throws(() => recordMessage(session, changed), /different content or direction/);
  assert.equal(getMessages(session).length, 1);
  assert.equal(recordMessage(session, { ...input, id: 'another-id' }).created, true);
});

test('an interrupted send becomes uncertain without repeating its delivery', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'interrupted' });
  const input = { id: 'interrupted-id', direction: 'to_codex', message: 'Possibly delivered.' };
  recordMessage(session, input);
  updateSession(session, state => {
    state.messages['interrupted-id'].senderPid = 2_147_483_647;
  });
  assert.equal(getMessages(session)[0].status, 'uncertain');
  const repeated = recordMessage(session, input);
  assert.equal(repeated.created, false);
  assert.equal(repeated.message.status, 'uncertain');
  assert.equal(readSession(session).messages['interrupted-id'].status, 'uncertain');
});

test('transport outcomes persist independently and do not block later messages', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'outcomes' });
  for (const status of ['submitted', 'failed', 'uncertain']) {
    recordMessage(session, { id: status, direction: 'to_codex', message: `${status} test.` });
    const result = finishMessage(session, status, {
      status, error: status === 'submitted' ? undefined : { message: 'Transport issue.' },
      receipt: status === 'submitted' ? { accepted: true } : undefined,
    });
    assert.equal(result.status, status);
    assert.ok(result.updatedAt >= result.createdAt);
  }
  assert.deepEqual(getMessages(session).find(message => message.id === 'submitted').receipt, { accepted: true });
  assert.deepEqual(getMessages(session).find(message => message.id === 'failed').error, { message: 'Transport issue.' });
  assert.throws(() => finishMessage(session, 'failed', { status: 'completed' }), /status must/);
  assert.throws(() => finishMessage(session, 'not-found', { status: 'submitted' }), /does not belong/);
  assert.equal(getMessages(session).length, 3);
});

test('old schema 1 task history is retained but never controls new messaging', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'legacy' });
  const legacy = readSession(session);
  delete legacy.messages;
  delete legacy.desktop;
  legacy.activeRequestId = 'unfinished';
  legacy.requests = { unfinished: { id: 'unfinished', status: 'working', deadlineAt: 1 } };
  fs.writeFileSync(session.stateFile, JSON.stringify(legacy));
  assert.deepEqual(readSession(session).messages, {});
  assert.equal(readSession(session).desktop, null);
  assert.equal(recordMessage(session, { direction: 'to_claude', message: 'Independent update.' }).created, true);
  assert.deepEqual(readSession(session).requests, legacy.requests);
  assert.equal(readSession(session).activeRequestId, 'unfinished');
  assert.equal(getMessages(session).length, 1);
});

test('message IDs reject prototype names and unsafe values', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'identifiers' });
  for (const id of ['', '../outside', 'x'.repeat(101), '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 3, null]) {
    assert.throws(() => recordMessage(session, { id, direction: 'to_claude', message: 'Test.' }), /Invalid message ID/);
    assert.throws(() => finishMessage(session, id, { status: 'submitted' }), /Invalid message ID/);
  }
  assert.deepEqual(getMessages(session), []);
});

test('validation uses UTF-8 bytes and preserves arbitrary Unicode text unchanged', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'validation' });
  for (const message of ['', '   ', 42, 'é'.repeat(32_769), 'x'.repeat(65_537)]) {
    assert.throws(() => recordMessage(session, { direction: 'to_claude', message }), /message must/);
  }
  assert.throws(() => recordMessage(session, { direction: 'other', message: 'Test.' }), /direction must/);
  const message = 'Hello 👋\n日本語 e\u0301\n{"arbitrary":"text"}\n<message>/anything</message>';
  const unicode = recordMessage(session, { direction: 'to_claude', message });
  assert.equal(unicode.message.message, message);
  assert.equal(getMessages(session)[0].message, message);
  assert.deepEqual(Object.keys(unicode.message).sort(), ['id', 'direction', 'message', 'createdAt', 'orderAt', 'startedTick', 'attemptId', 'senderPid', 'status', 'fingerprint'].sort());
  const result = recordMessage(session, { direction: 'to_claude', message: 'é'.repeat(32_768) });
  assert.equal(Buffer.byteLength(result.message.message), 65_536);
  assert.equal(recordMessage(session, { direction: 'to_codex', message: 'x'.repeat(65_536) }).created, true);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => finishMessage(session, result.message.id, { status: 'failed', error: cyclic }), /JSON-serializable/);
  assert.throws(() => finishMessage(session, result.message.id, { status: 'submitted', receipt: 1n }), /JSON-serializable/);
});

test('history is newest first, respects limit, and does not expose mutable persisted records', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'history' });
  for (let index = 0; index < 25; index++) recordMessage(session, { id: `message-${index}`, direction: 'to_codex', message: `${index}` });
  updateSession(session, state => {
    for (let index = 0; index < 25; index++) state.messages[`message-${index}`].createdAt = index;
  });
  assert.equal(getMessages(session).length, 20);
  assert.deepEqual(getMessages(session, 3).map(message => message.id), ['message-24', 'message-23', 'message-22']);
  assert.deepEqual(getMessages(session, 0), []);
  assert.equal(getMessages(session, 100).length, 25);
  const copied = getMessages(session, 1); copied[0].message = 'Not persisted.';
  assert.equal(getMessages(session, 1)[0].message, '24');
  for (const limit of [-1, 1.5, '2', Infinity]) assert.throws(() => getMessages(session, limit), /nonnegative integer/);
});

test('session binding remains stable and rejects tampered ownership', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'bound' });
  assert.deepEqual(createSession({ ...setup, threadId: 'bound' }), session);
  const other = path.join(setup.root, 'different-project');
  fs.mkdirSync(other);
  assert.throws(() => createSession({ ...setup, cwd: other, threadId: 'bound' }), /already bound/);
  assert.throws(() => loadSession({ stateDir: setup.stateDir, sessionKey: '../outside' }), /Invalid session key/);
  const state = readSession(session); state.threadId = 'another-chat';
  fs.writeFileSync(session.stateFile, JSON.stringify(state));
  assert.throws(() => readSession(session), /Invalid bridge state/);
});

test('connection updates and generic locks persist and release on callback errors', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'connection' });
  updateSession(session, state => { state.desktop = { claudeSessionId: 'selected' }; });
  assert.deepEqual(readSession(session).desktop, { claudeSessionId: 'selected' });
  const lockDir = path.join(setup.root, 'binding-lock');
  assert.throws(() => withStateLock(lockDir, () => { throw new Error('callback failed'); }), /callback failed/);
  assert.equal(withStateLock(lockDir, () => 'available'), 'available');
  assert.equal(fs.existsSync(path.join(lockDir, 'state.lock')), false);
});

test('new pair history excludes previous pairs and unscoped legacy messages without deleting them', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 're-paired-history' });
  recordMessage(session, { id: 'legacy', direction: 'to_claude', message: 'Legacy conversation.' });
  recordMessage(session, { id: 'a', pairId: 'pair-a', direction: 'to_claude', message: 'Private to Claude A.' });
  recordMessage(session, { id: 'b', pairId: 'pair-b', direction: 'to_codex', message: 'From Claude B.' });
  assert.deepEqual(getMessages(session, 20, 'pair-a').map(record => record.message), ['Private to Claude A.']);
  assert.deepEqual(getMessages(session, 20, 'pair-b').map(record => record.message), ['From Claude B.']);
  assert.deepEqual(getMessages(session, 20, 'pair-c'), []);
  assert.equal(getMessages(session).length, 3);
  assert.deepEqual(Object.keys(readSession(session).messages), ['legacy', 'pair-a:a', 'pair-b:b']);
});

test('the same external message ID belongs independently to each pair', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 're-paired-ids' });
  const input = { id: 'same-id', direction: 'to_claude', message: 'Same text is independent.' };
  const oldMessage = recordMessage(session, { ...input, pairId: 'pair-a' });
  const newMessage = recordMessage(session, { ...input, pairId: 'pair-b' });
  assert.equal(oldMessage.created, true);
  assert.equal(newMessage.created, true);
  assert.equal(recordMessage(session, { ...input, pairId: 'pair-a' }).created, false);
  assert.equal(recordMessage(session, { ...input, pairId: 'pair-b' }).created, false);
  assert.throws(() => recordMessage(session, { ...input, pairId: 'pair-b', message: 'Changed body.' }), /different content/);
  assert.equal(recordMessage(session, { ...input, pairId: 'pair-c', message: 'Changed body.' }).created, true);
  assert.throws(() => finishMessage(session, input.id, { status: 'submitted' }), /does not belong/);
});

test('direct messages with one ID are independent for each sender and recipient', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'direct-routes' });
  const codex = { kind: 'codex', id: 'codex-chat' };
  const claudeA = { kind: 'claude', id: 'claude-a' };
  const claudeB = { kind: 'claude', id: 'claude-b' };
  const toA = { from: codex, to: claudeA };
  const toB = { from: codex, to: claudeB };
  const fromA = { from: claudeA, to: codex };
  const input = { id: 'shared-id', direction: 'to_claude', message: 'Hello.', route: toA };

  assert.equal(recordMessage(session, input).created, true);
  assert.equal(recordMessage(session, { ...input, route: toB }).created, true);
  assert.equal(recordMessage(session, { ...input, direction: 'to_codex', route: fromA }).created, true);
  assert.equal(recordMessage(session, input).created, false);
  assert.throws(() => recordMessage(session, { ...input, message: 'Changed text.' }), /different content/);
  assert.throws(() => recordMessage(session, { ...input, direction: 'to_codex' }), /direction does not match/);
  assert.throws(() => finishMessage(session, 'shared-id', { status: 'submitted' }), /does not belong/);

  const submitted = finishMessage(session, 'shared-id', { route: toA, status: 'submitted', receipt: { accepted: true } });
  assert.deepEqual(submitted.route, toA);
  assert.equal(getMessages(session).find(record => record.route?.to.id === 'claude-a').status, 'submitted');
  assert.equal(getMessages(session).find(record => record.route?.to.id === 'claude-b').status, 'sending');
  assert.equal(getMessages(session).find(record => record.route?.from.kind === 'claude').status, 'sending');
  assert.equal(Object.keys(readSession(session).messages).filter(key => key.startsWith('route:')).length, 3);

  recordMessage(session, { id: 'legacy', direction: 'to_claude', message: 'Old history.' });
  recordMessage(session, { id: 'paired', pairId: 'old-pair', direction: 'to_claude', message: 'Old pair.' });
  assert.equal(getMessages(session).length, 5);
  assert.equal(getMessages(session, 1, undefined, codex).length, 1);
  assert.equal(getMessages(session, 20, undefined, codex).length, 2);
  assert.equal(getMessages(session, 20, undefined, claudeA).length, 1);
  assert.deepEqual(getMessages(session, 20, undefined, claudeB), []);
  assert.equal(getMessages(session, 20, 'old-pair').length, 1);
});

test('direct message routes reject malformed endpoints and cannot mix with legacy pairs', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'invalid-direct-routes' });
  const codex = { kind: 'codex', id: 'codex-chat' };
  const claude = { kind: 'claude', id: 'claude-chat' };
  const route = { from: codex, to: claude };
  const input = { id: 'one', direction: 'to_claude', message: 'Text.' };
  for (const invalidRoute of [null, {}, { from: codex }, { from: codex, to: codex },
    { from: codex, to: { ...claude, id: '' } }, { from: { ...codex, kind: 'other' }, to: claude },
    { from: codex, to: { ...claude, extra: true } }, { ...route, extra: true }]) {
    assert.throws(() => recordMessage(session, { ...input, route: invalidRoute }), /Invalid message route|must be nonempty/);
    assert.throws(() => finishMessage(session, input.id, { status: 'submitted', route: invalidRoute }), /Invalid message route|must be nonempty/);
  }
  assert.throws(() => recordMessage(session, { ...input, route, pairId: 'old-pair' }), /cannot be combined/);
  assert.throws(() => finishMessage(session, input.id, { route, pairId: 'old-pair', status: 'submitted' }), /cannot be combined/);
  assert.throws(() => getMessages(session, 20, 'old-pair', codex), /cannot be combined/);
  assert.throws(() => getMessages(session, 20, undefined, { ...codex, id: '' }), /must be nonempty/);
});

test('the same Codex UUID and message ID remain independent across local and configured SSH hosts', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'claude:host-routing' });
  const from = { kind: 'claude', id: 'host-routing' };
  const local = { from, to: { kind: 'codex', id: '4b7136a7-a344-4edb-90ea-297b56fd2a9c' } };
  const remoteA = { from, to: { ...local.to, host_id: 'ssh:host-a' } };
  const remoteB = { from, to: { ...local.to, host_id: 'ssh:host-b' } };
  const input = { id: 'same-id', direction: 'to_codex', message: 'An independent delivery per host.' };
  for (const route of [local, remoteA, remoteB]) assert.equal(recordMessage(session, { ...input, route }).created, true);
  const localKey = `route:${createHash('sha256').update(JSON.stringify(local)).digest('hex')}:${input.id}`;
  assert.deepEqual(readSession(session).messages[localKey].route, local, 'legacy local route shape and hash must remain unchanged');
  finishMessage(session, input.id, { route: remoteA, status: 'submitted', receipt: { host_id: 'ssh:host-a' } });
  finishMessage(session, input.id, { route: remoteB, status: 'uncertain' });
  for (const [route, status] of [[local, 'sending'], [remoteA, 'submitted'], [remoteB, 'uncertain']]) {
    const repeated = recordMessage(session, { ...input, route });
    assert.equal(repeated.created, false);
    assert.equal(repeated.message.status, status);
    assert.deepEqual(repeated.message.route, route);
  }
  assert.equal(getMessages(session, 20, undefined, from).length, 3);
  assert.throws(() => recordMessage(session, { ...input, route: remoteA, message: 'Changed text.' }), /different content/);
  assert.throws(() => finishMessage(session, input.id, {
    route: { from, to: { ...local.to, host_id: 'ssh:unknown-host' } }, status: 'submitted',
  }), /does not belong/);
});

test('route hosts accept only bounded SSH aliases on Codex endpoints', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'route-host-validation' });
  const from = { kind: 'claude', id: 'claude-caller' };
  const to = { kind: 'codex', id: 'codex-recipient' };
  const input = { id: 'host-validation', direction: 'to_codex', message: 'A bounded destination.' };
  for (const host_id of [undefined, null, 1, '', 'local', 'ssh:', 'ssh:-option', 'ssh:user@host',
    'ssh:host;command', 'ssh:host\n', 'ssh:host\r\n', `ssh:${'a'.repeat(129)}`]) {
    const route = { from, to: { ...to, host_id } };
    assert.throws(() => recordMessage(session, { ...input, route }), /Invalid message route host/);
    assert.throws(() => finishMessage(session, input.id, { route, status: 'submitted' }), /Invalid message route host/);
  }
  for (const route of [
    { from: { ...from, host_id: 'ssh:host' }, to },
    { from, to: { ...to, host_id: 'ssh:host', extra: true } },
  ]) assert.throws(() => recordMessage(session, { ...input, route }), /Invalid message route/);
  const accepted = { from, to: { ...to, host_id: `ssh:${'a'.repeat(128)}` } };
  assert.deepEqual(recordMessage(session, { ...input, route: accepted }).message.route, accepted);
});

test('sender history distinguishes a remote Codex identity from the same local UUID', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'codex-history-hosts' });
  const local = { kind: 'codex', id: 'same-codex-uuid' };
  const remote = { ...local, host_id: 'ssh:remote-host' };
  const input = { id: 'same-id', direction: 'to_claude', message: 'A host-specific sender.',
    route: { from: local, to: { kind: 'claude', id: 'claude-recipient' } } };
  recordMessage(session, input);
  recordMessage(session, { ...input, route: { ...input.route, from: remote } });
  assert.deepEqual(getMessages(session, 20, undefined, local).map(record => record.route.from), [local]);
  assert.deepEqual(getMessages(session, 20, undefined, remote).map(record => record.route.from), [remote]);
});

test('an in-flight outcome from a disconnected pair updates only its own partition', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 're-paired-inflight' });
  updateSession(session, state => { state.desktop = { pairId: 'pair-old' }; });
  recordMessage(session, { id: 'inflight', pairId: 'pair-old', direction: 'to_codex', message: 'Old operation.' });
  updateSession(session, state => { state.desktop = { pairId: 'pair-new' }; });
  recordMessage(session, { id: 'inflight', pairId: 'pair-new', direction: 'to_codex', message: 'New operation.' });
  finishMessage(session, 'inflight', { pairId: 'pair-old', status: 'submitted', receipt: { accepted: true } });
  assert.equal(getMessages(session, 20, 'pair-old')[0].status, 'submitted');
  assert.equal(getMessages(session, 20, 'pair-new')[0].status, 'sending');
  assert.equal(getMessages(session, 20, 'pair-new')[0].receipt, undefined);
  finishMessage(session, 'inflight', { pairId: 'pair-new', status: 'uncertain', error: 'New transport closed.' });
  assert.equal(getMessages(session, 20, 'pair-old')[0].status, 'submitted');
  assert.equal(getMessages(session, 20, 'pair-new')[0].status, 'uncertain');
});

test('pair IDs cannot escape their storage partition or masquerade as object properties', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'pair-identifiers' });
  for (const pairId of ['', '../other', 'a:b', 'x'.repeat(101), '__proto__', 'constructor', 'prototype', null, 7]) {
    assert.throws(() => recordMessage(session, { pairId, direction: 'to_codex', message: 'Test.' }), /Invalid pair ID/);
    assert.throws(() => finishMessage(session, 'id', { pairId, status: 'submitted' }), /Invalid pair ID/);
    assert.throws(() => getMessages(session, 20, pairId), /Invalid pair ID/);
  }
});

test('transient Windows rename failures retry the same prepared receipt without duplicate state',
  { skip: process.platform !== 'win32' && 'Windows replacement retry is platform-specific.' }, async t => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      await t.test(code, async sub => {
        const setup = await fixture(sub);
        const session = createSession({ ...setup, threadId: `rename-${code}` });
        recordMessage(session, { id: 'one-message', pairId: 'pair-a', direction: 'to_codex', message: 'Already sent once.' });
        const rename = fs.renameSync;
        const write = fs.writeFileSync;
        const attempts = [];
        let preparedWrites = 0;
        sub.mock.method(fs, 'renameSync', (source, destination) => {
          if (destination === session.stateFile) {
            attempts.push(source);
            if (attempts.length <= 2) throw Object.assign(new Error('Temporary replacement failure'), { code });
          }
          return rename(source, destination);
        });
        sub.mock.method(fs, 'writeFileSync', (target, ...args) => {
          if (typeof target === 'string' && target.startsWith(`${session.stateFile}.`) && target.endsWith('.tmp')) preparedWrites++;
          return write(target, ...args);
        });
        const result = finishMessage(session, 'one-message', { pairId: 'pair-a', status: 'submitted', receipt: { accepted: true } });
        assert.equal(result.status, 'submitted');
        assert.equal(attempts.length, 3);
        assert.equal(new Set(attempts).size, 1, 'replacement retries must reuse the same prepared document');
        assert.equal(preparedWrites, 1);
        assert.equal(getMessages(session, 20, 'pair-a').length, 1);
        assert.equal(getMessages(session, 20, 'pair-a')[0].status, 'submitted');
        assert.deepEqual(fs.readdirSync(session.dir), ['state.json']);
      });
    }
  });

test('non-transient rename errors fail once, preserve the original error, and clean up the temporary document', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'permanent-rename' });
  recordMessage(session, { id: 'one-message', direction: 'to_claude', message: 'Receipt still pending.' });
  const rename = fs.renameSync;
  const expected = Object.assign(new Error('Permanent disk failure'), { code: 'EIO' });
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === session.stateFile) { attempts++; throw expected; }
    return rename(source, destination);
  });
  assert.throws(() => finishMessage(session, 'one-message', { status: 'submitted' }), error => error === expected);
  assert.equal(attempts, 1);
  assert.equal(getMessages(session)[0].status, 'sending');
  assert.deepEqual(fs.readdirSync(session.dir), ['state.json']);
});

test('persistent Windows replacement contention stops at the retry deadline and retains the previous state',
  { skip: process.platform !== 'win32' && 'Windows replacement retry is platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'bounded-rename' });
    const rename = fs.renameSync;
    const expected = Object.assign(new Error('Replacement remains busy'), { code: 'EPERM' });
    let attempts = 0;
    let now = 100_000;
    const clock = () => { now += 250; return now; };
    t.mock.method(fs, 'renameSync', (source, destination) => {
      if (destination === session.stateFile) { attempts++; throw expected; }
      return rename(source, destination);
    });
    let callbacks = 0;
    assert.throws(() => updateSession(session, state => { callbacks++; state.changed = true; }, { now: clock }), error => error === expected);
    assert.equal(attempts, 4);
    assert.equal(callbacks, 1, 'retry must never invoke the state mutation twice');
    assert.equal(readSession(session).changed, undefined);
    assert.deepEqual(fs.readdirSync(session.dir), ['state.json']);
  });

test('H5 (win32): lowercase drive-letter MULTI_AGENT_BRIDGE_STATE_DIR cannot bypass legacy 1.x state dir detection',
  { skip: process.platform !== 'win32' && 'Windows drive-letter casing is platform-specific.' }, async t => {
    const setup = await fixture(t);
    const homeDir = path.join(setup.root, 'h5-home');
    const legacyV1 = path.join(homeDir, '.local', 'share', 'claude-codex-bridge');
    fs.mkdirSync(legacyV1, { recursive: true });
    const destination = defaultStatePath(homeDir);
    const flipDrive = p => (/^[A-Z]:/.test(p) ? p[0].toLowerCase() : p[0].toUpperCase()) + p.slice(1);
    const lowerDest = flipDrive(destination);

    assert.throws(
      () => defaultStateDir({ homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: lowerDest } }),
      err => err.reason === 'state_unavailable' && /claude-codex-bridge/.test(err.message),
    );
    assert.equal(fs.existsSync(destination), false);

    // Pinning via lowercase drive letter still warns and registers the pin for ensureStateDirectory.
    const lowerLegacy = flipDrive(legacyV1);
    assert.equal(defaultStateDir({ homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: lowerLegacy } }).toLowerCase(), legacyV1.toLowerCase());
    assert.match(stateDirectoryWarning(lowerLegacy, { homeDir }), /claude-codex-bridge/);
    fs.renameSync(legacyV1, destination);
    assert.throws(
      () => ensureStateDirectory(path.join(lowerLegacy, 'sub')),
      err => err.reason === 'state_unavailable',
    );
    assert.equal(fs.existsSync(legacyV1), false);
  });

test('2A-L8: rejected legacy pin does not pollute legacyPins after offline reconciliation', async t => {
  const setup = await fixture(t);
  const homeDir = path.join(setup.root, 'l8-home');
  const legacyV1 = path.join(homeDir, '.local', 'share', 'claude-codex-bridge');
  const destination = defaultStatePath(homeDir);
  fs.mkdirSync(legacyV1, { recursive: true });
  fs.mkdirSync(destination, { recursive: true });

  // 1. Separate legacy + current default rejects via verifyLegacyPeers and must NOT pin legacyV1's inode.
  assert.throws(
    () => defaultStateDir({ homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: legacyV1 } }),
    err => err.reason === 'state_unavailable' && /separate/.test(err.message),
  );

  // 2. Mismatched old state env var rejects via oldVariables loop and must NOT pin legacyV1's inode either.
  fs.rmdirSync(destination);
  assert.throws(
    () => defaultStateDir({
      homeDir,
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: legacyV1,
        CLAUDE_CODEX_BRIDGE_STATE_DIR: path.join(homeDir, 'other-dir'),
      },
    }),
    err => err.reason === 'state_unavailable' && /points away/.test(err.message),
  );

  // 3. Offline reconciliation replaces legacyV1 with a freshly reconciled directory (new inode; keep old dir alive to prevent inode reuse).
  const archivedOld = path.join(homeDir, 'archived-legacy-v1');
  fs.renameSync(legacyV1, archivedOld);
  fs.mkdirSync(legacyV1, { recursive: true });

  // Must succeed cleanly instead of falsely throwing movedPin() from the earlier rejected calls.
  assert.equal(defaultStateDir({ homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: legacyV1 } }), legacyV1);
});

test('C4-P1#2: createSession refuses a symlink/junction session directory before writing state.json', async t => {
  const setup = await fixture(t);
  const threadId = 'symlink-session-target';
  const sessionKey = createHash('sha256').update(threadId).digest('hex');
  const realTarget = path.join(setup.root, 'outside-dir');
  fs.mkdirSync(realTarget, { recursive: true });
  fs.mkdirSync(setup.stateDir, { recursive: true });
  const linkDir = path.join(setup.stateDir, sessionKey);
  fs.symlinkSync(realTarget, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  // Default lock path rejects in state-lock.mjs before creating state.lock.
  assert.throws(() => createSession({ ...setup, threadId }), { reason: 'state_unavailable' });
  // Even with an injected lock, createSession itself verifies lstatSync(session.dir) before save().
  assert.throws(
    () => createSession({ ...setup, threadId }, { lock: (_s, fn) => fn() }),
    { reason: 'state_unavailable' },
  );
  assert.deepEqual(fs.readdirSync(realTarget), []);
});

test('C4-P1#4: readBoundedJson uses BigInt stat identity, classifies in-place growth as retryable read, and replaceTextSync does not mask rename errors', async t => {
  const setup = await fixture(t);
  const file = path.join(setup.root, 'bounded.json');
  fs.writeFileSync(file, JSON.stringify({ ok: 1 }));

  // 1. BigInt 64-bit inode collision above MAX_SAFE_INTEGER is caught via { bigint: true } stat calls.
  const origLstat = fs.lstatSync;
  const origFstat = fs.fstatSync;
  const seenBigInt = [];
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (target === file) seenBigInt.push(opts?.bigint === true);
    const s = origLstat(target, opts);
    if (target !== file) return s;
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ino: 9007199254740993n });
  });
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    seenBigInt.push(opts?.bigint === true);
    const s = origFstat(fd, opts);
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ino: 9007199254740992n });
  });
  const phases = [];
  assert.throws(
    () => readBoundedJson(file, 4096, {
      invalid(phase) { phases.push(phase); return new Error(`phase:${phase}`); },
      validate: v => v,
    }),
    /phase:open/,
  );
  assert.ok(seenBigInt.length >= 2 && seenBigInt.every(Boolean), 'all lstatSync/fstatSync calls must pass { bigint: true }');
  assert.deepEqual(phases, ['open']);
  fs.lstatSync.mock.restore();
  fs.fstatSync.mock.restore();

  // 2. In-place growth between fstatSync and readSync throws invalid('read') instead of invalid('json'),
  // and readSession retries STATE_CHANGED cleanly.
  const session = createSession({ ...setup, threadId: 'inplace-growth' });
  const origRead = fs.readSync;
  let grew = false;
  t.mock.method(fs, 'readSync', (fd, buf, offset, len, pos) => {
    if (!grew) {
      grew = true;
      fs.appendFileSync(session.stateFile, '   ');
    }
    return origRead(fd, buf, offset, len, pos);
  });
  const growthPhases = [];
  assert.throws(
    () => readBoundedJson(session.stateFile, 1024 * 1024, {
      invalid(phase) { growthPhases.push(phase); return new Error(`phase:${phase}`); },
      validate: v => v,
    }),
    /phase:read/,
  );
  assert.deepEqual(growthPhases, ['read']);
  grew = false;
  // readSession automatically retries the in-place growth and returns the valid session!
  assert.equal(readSession(session).threadId, 'inplace-growth');
  fs.readSync.mock.restore();

  // 3. replaceTextSync finally unlink failure must NOT mask the original rename error.
  const renameErr = Object.assign(new Error('Original rename busy'), { code: 'EBUSY' });
  const unlinkErr = Object.assign(new Error('Cleanup denied'), { code: 'EPERM' });
  const origRename = fs.renameSync;
  const origUnlink = fs.unlinkSync;
  let tmpSeen;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === file) { tmpSeen = src; throw renameErr; }
    return origRename(src, dst);
  });
  t.mock.method(fs, 'unlinkSync', target => {
    if (target === tmpSeen) throw unlinkErr;
    return origUnlink(target);
  });
  let ticks = 0;
  assert.throws(() => replaceTextSync(file, '{"ok":2}\n', { now: () => (ticks += 2000) }), err => err === renameErr);
  fs.unlinkSync.mock.restore();
  if (tmpSeen && fs.existsSync(tmpSeen)) fs.unlinkSync(tmpSeen);
});

test('C4-P2#7: allocateOrder retries transient Windows sharing errors and concurrent clock swaps', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'order-retry' });
  const clockFile = path.join(setup.stateDir, 'order', 'clock.json');
  const firstOrder = allocateOrder(session);
  assert.equal(fs.existsSync(clockFile), true);

  // 1. Concurrent swap (lstatSync sees an older/different file on first open, then normal file on retry).
  const alt = path.join(setup.root, 'alt-clock.json');
  fs.writeFileSync(alt, `${firstOrder + 50}\n`);
  const origLstat = fs.lstatSync;
  let swapped = false;
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (target === clockFile && !swapped) {
      swapped = true;
      return origLstat(alt, opts);
    }
    return origLstat(target, opts);
  });
  const secondOrder = allocateOrder(session);
  assert.equal(swapped, true);
  assert.ok(secondOrder > firstOrder);
  fs.lstatSync.mock.restore();

  // 2. Transient Windows sharing violation on openSync retries cleanly.
  if (process.platform === 'win32') {
    const origOpen = fs.openSync;
    let sharingHits = 0;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === clockFile && ++sharingHits <= 2) {
        throw Object.assign(new Error('Temporary sharing violation'), { code: 'EBUSY' });
      }
      return origOpen(target, ...args);
    });
    const thirdOrder = allocateOrder(session);
    assert.equal(sharingHits, 3);
    assert.ok(thirdOrder > secondOrder);
  }
});

test('C4-P2#10: hasUnsafeNodeDebug parses custom env NODE_DEBUG and NODE_DEBUG_NATIVE with win32 case-insensitive keys, POSIX exact-case keys, wildcards, and TLS flags', async () => {
  assert.equal(hasUnsafeNodeDebug({}), false);
  assert.equal(hasUnsafeNodeDebug(null), false);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: '' }), false);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: 'fs,cluster,module' }), false);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: 'http?' }), false);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: 'http' }), true);
  assert.equal(hasUnsafeNodeDebug({ node_debug: 'HTTP*' }, { platform: 'win32' }), true);
  assert.equal(hasUnsafeNodeDebug({ Node_Debug: 'foo, *_process ,bar' }, { platform: 'win32' }), true);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: '*' }), true);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: 'http', node_debug: '' }, { platform: 'win32' }), false, 'win32 last-key override clears earlier key');
  assert.equal(hasUnsafeNodeDebug({ node_debug: '', NODE_DEBUG: 'tls' }, { platform: 'win32' }), true, 'win32 last-key override enables later key');
  assert.equal(hasUnsafeNodeDebug({ node_debug_native: 'tls' }, { platform: 'win32' }), true);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG_NATIVE: '   ' }), false);
  assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG_NATIVE: '1' }), true);

  // R7-9: On POSIX, exact uppercase lookup prevents lowercase keys from shadowing active NODE_DEBUG / NODE_DEBUG_NATIVE / NODE_OPTIONS.
  for (const platform of ['darwin', 'linux']) {
    assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG_NATIVE: '1', node_debug_native: '' }, { platform }), true);
    assert.equal(hasUnsafeNodeDebug({ NODE_DEBUG: 'http', node_debug: '' }, { platform }), true);
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: '--trace-tls', node_options: '' }, { platform }), true);
    assert.equal(hasUnsafeNodeDebug({ node_debug_native: 'tls' }, { platform }), false);
    assert.equal(hasUnsafeNodeDebug({ node_debug: 'http' }, { platform }), false);
  }

  // R7-9: NODE_OPTIONS and process.execArgv detect --trace-tls and --tls-keylog (including underscore aliases).
  for (const opts of [
    '--trace-tls',
    '--trace_tls',
    '--tls-keylog',
    '--tls_keylog',
    '--tls-keylog=/tmp/keys.log',
    '--tls-keylog="/tmp/my keys.log"',
    '--tls_keylog=/tmp/keys.log',
    '--require=/a.js --trace-tls --max-old-space-size=4096',
    '--max-old-space-size=4096 --tls-keylog /tmp/keys.log',
  ]) {
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: opts }), true, `expected unsafe for NODE_OPTIONS=${opts}`);
  }
  for (const opts of [
    '',
    '   ',
    '--max-old-space-size=4096',
    '--require=/tmp/trace-tls.js',
    '--require="/tmp/my --tls-keylog.js"',
  ]) {
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: opts }), false, `expected safe for NODE_OPTIONS=${opts}`);
  }
  assert.equal(hasUnsafeNodeDebug({ node_options: '--tls-keylog=/tmp/k' }, { platform: 'win32' }), true);
  assert.match(UNSAFE_NODE_DEBUG_ADVICE, /--trace-tls/);
  assert.match(UNSAFE_NODE_DEBUG_ADVICE, /--tls-keylog/);

  // Real subprocess with process.execArgv carrying --trace-tls and --tls-keylog=...
  const nodeDebugUrl = new URL('../lib/node-debug.mjs', import.meta.url).href;
  const probeScript = `import { hasUnsafeNodeDebug } from ${JSON.stringify(nodeDebugUrl)}; process.stdout.write(String(hasUnsafeNodeDebug()));`;
  const keylogSink = process.platform === 'win32' ? 'NUL' : '/dev/null';
  for (const flag of ['--trace-tls', `--tls-keylog=${keylogSink}`]) {
    const res = spawnSync(process.execPath, [flag, '--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(res.status, 0, `${flag} probe exited ${res.status}: ${res.stderr}`);
    assert.equal(res.stdout, 'true', `process.execArgv ${flag} must trigger hasUnsafeNodeDebug()`);
  }
});

test('R2-C4-P2#9: createSession fails closed with state_unavailable on dangling symlink state.json without overwriting it', async t => {
  const setup = await fixture(t);
  const threadId = 'dangling-symlink-state';
  const sessionKey = createHash('sha256').update(threadId).digest('hex');
  const sessionDir = path.join(setup.stateDir, sessionKey);
  const stateFile = path.join(sessionDir, 'state.json');
  const missingTarget = path.join(setup.root, 'does-not-exist.json');
  fs.mkdirSync(sessionDir, { recursive: true });

  // Attempt real dangling file symlink when permitted by OS, plus deterministic mock check if OS refuses file symlink.
  let createdRealSymlink = false;
  try {
    fs.symlinkSync(missingTarget, stateFile, 'file');
    createdRealSymlink = true;
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
  }

  if (createdRealSymlink) {
    assert.equal(fs.existsSync(stateFile), false, 'dangling symlink makes existsSync return false');
    assert.equal(fs.lstatSync(stateFile).isSymbolicLink(), true);
    assert.throws(() => createSession({ ...setup, threadId }), { reason: 'state_unavailable' });
    assert.equal(fs.lstatSync(stateFile).isSymbolicLink(), true, 'dangling symlink must not be overwritten');
    assert.equal(fs.existsSync(missingTarget), false);
  } else {
    // Fallback on unprivileged Windows without Developer Mode: simulate dangling symlink via lstatSync while existsSync is false.
    const origLstat = fs.lstatSync;
    const sample = origLstat(sessionDir);
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === stateFile) {
        return Object.assign(Object.create(Object.getPrototypeOf(sample)), sample, {
          size: opts?.bigint ? 0n : 0,
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => true,
        });
      }
      return origLstat(target, opts);
    });
    assert.throws(() => createSession({ ...setup, threadId }), { reason: 'state_unavailable' });
    assert.equal(fs.existsSync(stateFile), false, 'createSession must not write over simulated dangling symlink');
  }
});

test('R2-C4-P2#10a: pinnedPowerShellPath honors last-key-wins case-insensitive SYSTEMROOT and defaults only when final value is undefined', () => {
  assert.equal(pinnedPowerShellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(pinnedPowerShellPath(null), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(
    pinnedPowerShellPath({ SystemRoot: 'C:\\Windows', SYSTEMROOT: 'D:\\Win' }),
    'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    pinnedPowerShellPath({ SYSTEMROOT: 'D:\\Win', systemroot: 'E:\\CustomWin' }),
    'E:\\CustomWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    pinnedPowerShellPath({ SystemRoot: 'D:\\Win', SYSTEMROOT: undefined }),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.throws(
    () => pinnedPowerShellPath({ SystemRoot: 'C:\\Windows', SYSTEMROOT: '' }),
    /local Windows drive path/,
  );
  assert.throws(
    () => pinnedPowerShellPath({ SystemRoot: 'C:\\Windows', systemroot: '\\\\server\\share' }),
    /local Windows drive path/,
  );
});

test('R7-2: createSession uses realpathSync.native and compares state.cwd case-insensitively on win32', async t => {
  const setup = await fixture(t);
  const canonicalCwd = fs.realpathSync.native(setup.cwd);
  if (process.platform === 'win32') {
    const flipDrive = p => (/^[A-Z]:/.test(p) ? p[0].toLowerCase() : p[0].toUpperCase()) + p.slice(1);
    const created = createSession({ stateDir: setup.stateDir, threadId: 'win-case-cwd', cwd: flipDrive(setup.cwd) });
    assert.equal(created.cwd, canonicalCwd, 'new session must persist canonical fs.realpathSync.native cwd');

    // Simulate a v1.0.6 ledger that recorded lowercase drive/path spelling.
    updateSession(created, state => { state.cwd = canonicalCwd.toLowerCase(); });
    const reopened = createSession({ stateDir: setup.stateDir, threadId: 'win-case-cwd', cwd: canonicalCwd });
    assert.equal(reopened.key, created.key);
  } else {
    const aliasCwd = path.join(setup.root, 'cwd-alias');
    fs.symlinkSync(setup.cwd, aliasCwd, 'dir');
    const created = createSession({ stateDir: setup.stateDir, threadId: 'posix-real-cwd', cwd: aliasCwd });
    assert.equal(created.cwd, canonicalCwd);
  }
  const otherDir = path.join(setup.root, 'other-dir-r7-2');
  fs.mkdirSync(otherDir);
  const boundId = process.platform === 'win32' ? 'win-case-cwd' : 'posix-real-cwd';
  assert.throws(
    () => createSession({ stateDir: setup.stateDir, threadId: boundId, cwd: otherDir }),
    { reason: 'state_unavailable' },
  );
});

test('R7-3: recordMessage expectedAttempt mismatch projects interruptedSend without mutating state.json', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'r7-3-attempt-mismatch' });
  const input = { id: 'msg-r7-3', direction: 'to_claude', message: 'Attempt body' };
  const attempt1 = recordMessage(session, input);
  finishMessage(session, input.id, { status: 'failed', reason: 'target_unavailable' });
  const attempt2 = recordMessage(session, { ...input, retryFailed: true });
  assert.notEqual(attempt2.message.attemptId, attempt1.message.attemptId);

  // Mark Attempt 2 as interrupted (dead PID + expired startedTick).
  updateSession(session, state => {
    state.messages[input.id].senderPid = 2_147_483_647;
    state.messages[input.id].startedTick -= 61_000;
  });

  for (const flags of [{ reconcileOnly: true }, { retryFailed: true }]) {
    const res = recordMessage(
      session,
      { ...input, ...flags, expectedAttempt: attempt1.message.attemptId },
      { peek: false },
    );
    assert.equal(res.created, false);
    assert.equal(res.message.attemptId, attempt2.message.attemptId);
    assert.equal(res.message.status, 'uncertain');
    assert.equal(res.message.error, 'The sending process ended or did not record an outcome; delivery is uncertain.');
    // Must be a non-mutating projection (disk record stays raw 'sending').
    assert.equal(readSession(session).messages[input.id].status, 'sending');
  }
});

test('R7-4: retryableFailure refuses id_conflict, queued_message_too_long, new_id, and non-retryable outcomes', async t => {
  assert.equal(retryableFailure({ status: 'failed', reason: 'id_conflict' }), false);
  assert.equal(retryableFailure({ status: 'failed', reason: 'queued_message_too_long' }), false);
  assert.equal(retryableFailure({ status: 'failed', reason: 'target_unavailable', retry: 'new_id' }), false);
  assert.equal(retryableFailure({ status: 'failed', reason: 'prior_uncertain' }), false);
  assert.equal(retryableFailure({ status: 'failed', reason: 'submitted' }), false);
  assert.equal(retryableFailure({ status: 'failed', reason: 'target_unavailable' }), true);
  assert.equal(retryableFailure({ status: 'failed', reason: 'target_busy' }), true);

  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'r7-4-id-conflict' });
  const input = { id: 'msg-r7-4', direction: 'to_claude', message: 'Conflict test' };
  recordMessage(session, input);
  finishMessage(session, input.id, { status: 'failed', reason: 'id_conflict' });
  const retried = recordMessage(session, { ...input, retryFailed: true });
  assert.equal(retried.created, false);
  assert.equal(retried.message.status, 'failed');
  assert.equal(retried.message.reason, 'id_conflict');
});

test('R7-10: scrubChildEnv strips API/proxy/debug vars and unsafe NODE_OPTIONS TLS flags; path helpers reject control chars', () => {
  const scrubbed = scrubChildEnv({
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'rt',
    ANTHROPIC_API_KEY: 'ak',
    ANTHROPIC_AUTH_TOKEN: 'at',
    OPENAI_API_KEY: 'ok',
    CODEX_API_KEY: 'ck',
    GEMINI_API_KEY: 'gk',
    GOOGLE_API_KEY: 'gok',
    NODE_DEBUG: 'http',
    NODE_DEBUG_NATIVE: 'tls',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:8080',
    https_proxy: 'http://127.0.0.1:8443',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    no_proxy: 'localhost',
    NODE_OPTIONS: '--require="C:/dir with space/cli.cjs" --trace-tls --tls-keylog "/tmp/my keys.log" --tls_keylog=/tmp/k2 --max-old-space-size=4096',
    SAFE_KEEP: 'ok',
  });
  assert.deepEqual(scrubbed, {
    NODE_OPTIONS: '--require="C:/dir with space/cli.cjs" --max-old-space-size=4096',
    SAFE_KEEP: 'ok',
  });

  const onlyUnsafeOpts = scrubChildEnv({ NODE_OPTIONS: '--trace_tls --tls-keylog /tmp/keys.log', KEEP: '1' });
  assert.deepEqual(onlyUnsafeOpts, { KEEP: '1' });
  assert.equal(Object.hasOwn(onlyUnsafeOpts, 'NODE_OPTIONS'), false);

  const strippedAllOpts = scrubChildEnv({ NODE_OPTIONS: '--require=/a.js', KEEP: '1' }, { stripNodeOptions: true });
  assert.deepEqual(strippedAllOpts, { KEEP: '1' });

  for (const bad of ['C:\\Tools\\bin.exe\n', 'C:\\Tools\\bin.exe\r', 'C:\\Tools\\bin.exe\0']) {
    assert.equal(isLocalAbsolutePath(bad, 'win32'), false);
  }
  for (const bad of ['/usr/bin/agy\n', '/usr/bin/agy\r', '/usr/bin/agy\0']) {
    assert.equal(isLocalAbsolutePath(bad, 'darwin'), false);
    assert.equal(isLocalAbsolutePath(bad, 'linux'), false);
  }
  for (const badRoot of ['C:\\Windows\n', 'C:\\Windows\r', 'C:\\Windows\0']) {
    assert.throws(() => pinnedPowerShellPath({ SystemRoot: badRoot }), /local Windows drive path/);
  }
});

test('R7-11: truncateEscaped keeps escaped UTF-16 surrogate pairs whole and formatSenderLabel respects maxUnits without trailing space', () => {
  const pair = '\\udb40\\udc01';
  assert.equal(truncateEscaped(`${pair}abc`, 6), '');
  assert.equal(truncateEscaped(`${pair}abc`, 11), '');
  assert.equal(truncateEscaped(`${pair}abc`, 12), pair);
  assert.equal(truncateEscaped(`x${pair}`, 12), 'x');
  assert.equal(truncateEscaped(`x${pair}`, 13), `x${pair}`);

  assert.equal(formatSenderLabel('Codex task', 'abc', 10), 'Codex task');
  assert.equal(formatSenderLabel('Codex task', 'abc', 5), 'Codex');
  assert.equal(formatSenderLabel('Codex task', 'abc', 11), 'Codex task');
  assert.equal(formatSenderLabel('Codex task', '\u{E0001}', 18), 'Codex task');
  assert.equal(formatSenderLabel('Codex task', '', 200), 'Codex task');
  assert.equal(formatSenderLabel('Codex task', 'abc', 200), 'Codex task abc');
});

test('R8 C7-P2-1: store input validation errors carry invalid_argument and ledger-worker only defaults fs/storage errors to state_unavailable', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'r8-validation-worker' });
  const notADir = path.join(setup.root, 'file-not-dir');
  fs.writeFileSync(notADir, 'x');

  // 1. store.mjs input validation errors carry reason === 'invalid_argument'.
  assert.throws(() => createSession({ stateDir: setup.stateDir, threadId: '   ', cwd: setup.cwd }), { reason: 'invalid_argument' });
  assert.throws(() => createSession({ stateDir: setup.stateDir, threadId: 'non-dir', cwd: notADir }), { reason: 'invalid_argument' });
  assert.throws(() => loadSession({ stateDir: setup.stateDir, sessionKey: '../bad' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: '__proto__', direction: 'to_claude', message: 'hi' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', pairId: '../bad', direction: 'to_claude', message: 'hi' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', direction: 'bogus', message: 'hi' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', direction: 'to_claude', message: 'hi', manual: 'yes' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', direction: 'to_claude', message: '   ' }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', direction: 'to_claude', message: 'hi', route: { from: { kind: 'codex', id: 'a' }, to: { kind: 'codex', id: 'b' } } }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', direction: 'to_codex', message: 'hi', route: { from: { kind: 'claude', id: 'a' }, to: { kind: 'codex', id: 'b', host_id: 'bad' } } }), { reason: 'invalid_argument' });
  assert.throws(() => recordMessage(session, { id: 'ok', pairId: 'p', direction: 'to_claude', message: 'hi', route: { from: { kind: 'codex', id: 'a' }, to: { kind: 'claude', id: 'b' } } }), { reason: 'invalid_argument' });
  assert.throws(() => finishMessage(session, 'ok', { status: 'bogus' }), { reason: 'invalid_argument' });
  assert.throws(() => finishMessage(session, 'ok', { status: 'submitted', reason: 'target_unavailable' }), { reason: 'invalid_argument' });
  assert.throws(() => finishMessage(session, 'ok', { status: 'failed', error: 1n }), { reason: 'invalid_argument' });
  assert.throws(() => getMessages(session, -1), { reason: 'invalid_argument' });
  assert.throws(() => getMessages(session, 10, 'p', { kind: 'codex', id: 'a' }), { reason: 'invalid_argument' });

  // 2. Direct ledger-worker.mjs harness: logic/validation/cancel errors are NOT masked as state_unavailable;
  //    real fs/storage errors (syscall or EROFS/ENOSPC/EDQUOT) DO default to state_unavailable.
  const ledgerWorkerUrl = new URL('../lib/ledger-worker.mjs', import.meta.url).href;
  const ctrlBuf = new SharedArrayBuffer(4);
  const ctrl = new Int32Array(ctrlBuf);
  const evalCode = `
    const fs = require('node:fs');
    const { syncBuiltinESMExports } = require('node:module');
    const { workerData } = require('node:worker_threads');
    const ctrl = new Int32Array(workerData.ctrlBuf);
    const origOpen = fs.openSync;
    fs.openSync = function(target, ...rest) {
      if (target === workerData.stateFile) {
        const mode = Atomics.load(ctrl, 0);
        if (mode === 1) throw Object.assign(new Error('Simulated syscall EACCES'), { syscall: 'open', code: 'EACCES' });
        if (mode === 2) throw Object.assign(new Error('Simulated EROFS without syscall'), { code: 'EROFS' });
        if (mode === 3) throw Object.assign(new Error('Simulated ENOSPC without syscall'), { code: 'ENOSPC' });
        if (mode === 4) throw Object.assign(new Error('Simulated EDQUOT without syscall'), { code: 'EDQUOT' });
      }
      return origOpen.call(this, target, ...rest);
    };
    syncBuiltinESMExports();
    import(${JSON.stringify(ledgerWorkerUrl)});
  `;
  const w = new Worker(evalCode, { eval: true, workerData: { stateFile: session.stateFile, ctrlBuf } });
  t.after(() => w.terminate());
  const nextMessage = () => new Promise((resolve, reject) => {
    const onMsg = msg => { cleanup(); resolve(msg); };
    const onErr = err => { cleanup(); reject(err); };
    const cleanup = () => { w.off('message', onMsg); w.off('error', onErr); };
    w.on('message', onMsg);
    w.on('error', onErr);
  });
  assert.deepEqual(await nextMessage(), { ready: true });

  const until = Number(process.hrtime.bigint()) / 1e6 + 30_000;
  // (a) Unknown operation (logic error) -> reason is undefined (never masked as state_unavailable).
  w.postMessage({ id: 1, method: 'bogus_op', args: [], until });
  const logicRes = await nextMessage();
  assert.equal(logicRes.error.reason, undefined);
  assert.equal(reasonOf(logicRes.error), 'internal_error');

  // (b) Validation error inside worker -> preserves invalid_argument.
  w.postMessage({ id: 2, method: 'list', args: [session, -5, undefined], until });
  const valRes = await nextMessage();
  assert.equal(valRes.error.reason, 'invalid_argument');

  // (c) Cancelled request inside worker -> code ABORT_ERR, reason undefined (not state_unavailable).
  const stop = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(stop, 0, 1);
  w.postMessage({ id: 3, method: 'list', args: [session, 5, undefined], stop, until });
  const cancelRes = await nextMessage();
  assert.equal(cancelRes.error.code, 'ABORT_ERR');
  assert.equal(cancelRes.error.reason, undefined);
  assert.equal(reasonOf(cancelRes.error), 'cancelled');

  // (d) Actual fs/storage errors (syscall, EROFS, ENOSPC, EDQUOT) -> default to state_unavailable.
  for (const [mode, expectedSyscall] of [[1, true], [2, false], [3, false], [4, false]]) {
    Atomics.store(ctrl, 0, mode);
    w.postMessage({ id: 10 + mode, method: 'list', args: [session, 5, undefined], until });
    const fsRes = await nextMessage();
    assert.equal(fsRes.error.reason, 'state_unavailable', `mode ${mode} should report state_unavailable`);
    if (expectedSyscall) assert.match(fsRes.error.message, /Bridge storage could not be read or saved/);
  }
});

test('R8 C7-P2-2: createSession falls back to realpathSync.native(state.cwd) for symlink/junction/8.3/SUBST v1.0.6 ledgers', async t => {
  const setup = await fixture(t);
  const canonicalCwd = fs.realpathSync.native(setup.cwd);
  const session = createSession({ stateDir: setup.stateDir, threadId: 'r8-alias-cwd', cwd: setup.cwd });

  // 1. Real filesystem alias (NTFS junction on win32, directory symlink on POSIX) stored in state.cwd.
  const aliasCwd = path.join(setup.root, 'legacy-cwd-alias');
  fs.symlinkSync(setup.cwd, aliasCwd, process.platform === 'win32' ? 'junction' : 'dir');
  updateSession(session, state => { state.cwd = aliasCwd; });
  const reopenedAlias = createSession({ stateDir: setup.stateDir, threadId: 'r8-alias-cwd', cwd: setup.cwd });
  assert.equal(reopenedAlias.key, session.key);

  // 2. Simulated Windows 8.3 short path / SUBST drive stored in v1.0.6 state.cwd resolves case-insensitively on win32.
  if (process.platform === 'win32') {
    const substCwd = 'Z:\\LEGACY~1\\proj';
    updateSession(session, state => { state.cwd = substCwd; });
    const origRealpathNative = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', target => (
      target === substCwd ? canonicalCwd.toLowerCase() : origRealpathNative(target)
    ));
    const reopenedSubst = createSession({ stateDir: setup.stateDir, threadId: 'r8-alias-cwd', cwd: setup.cwd });
    assert.equal(reopenedSubst.key, session.key);
    fs.realpathSync.native.mock.restore();
  }

  // 3. Missing/deleted saved state.cwd or genuinely different directory still rejects with state_unavailable.
  updateSession(session, state => { state.cwd = path.join(setup.root, 'deleted-v106-dir'); });
  assert.throws(
    () => createSession({ stateDir: setup.stateDir, threadId: 'r8-alias-cwd', cwd: setup.cwd }),
    { reason: 'state_unavailable' },
  );
  const differentDir = path.join(setup.root, 'different-bound-dir');
  fs.mkdirSync(differentDir);
  updateSession(session, state => { state.cwd = differentDir; });
  assert.throws(
    () => createSession({ stateDir: setup.stateDir, threadId: 'r8-alias-cwd', cwd: setup.cwd }),
    { reason: 'state_unavailable' },
  );
});

test('R8 C7-P2-3: stateDirectoryWarning detects symlink and Windows junction legacy default state directories', async t => {
  const setup = await fixture(t);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Symlink/junction at ~/.local/share/claude-codex-bridge -> realStateDir is detected whether caller passes real path or link path.
  const homeDir = path.join(setup.root, 'r8-legacy-link-home');
  const shareDir = path.join(homeDir, '.local', 'share');
  const realStateDir = path.join(setup.root, 'real-legacy-target');
  fs.mkdirSync(shareDir, { recursive: true });
  fs.mkdirSync(realStateDir, { recursive: true });
  const legacyLink = path.join(shareDir, 'claude-codex-bridge');
  fs.symlinkSync(realStateDir, legacyLink, linkType);

  assert.equal(fs.lstatSync(legacyLink).isSymbolicLink(), true);
  assert.match(stateDirectoryWarning(realStateDir, { homeDir }), /claude-codex-bridge/);
  assert.match(stateDirectoryWarning(legacyLink, { homeDir }), /claude-codex-bridge/);

  // 2. Unrelated directory does not warn.
  const otherDir = path.join(setup.root, 'unrelated-state-dir');
  fs.mkdirSync(otherDir, { recursive: true });
  assert.equal(stateDirectoryWarning(otherDir, { homeDir }), undefined);

  // 3. Unusable first legacy candidate (regular file) does not hide a valid symlink/junction second legacy candidate.
  const homeDir2 = path.join(setup.root, 'r8-legacy-link-home-2');
  const shareDir2 = path.join(homeDir2, '.local', 'share');
  const realStateDir2 = path.join(setup.root, 'real-legacy-target-2');
  fs.mkdirSync(shareDir2, { recursive: true });
  fs.mkdirSync(realStateDir2, { recursive: true });
  fs.writeFileSync(path.join(shareDir2, 'claude-codex-bridge'), 'not-a-dir');
  fs.symlinkSync(realStateDir2, path.join(shareDir2, 'codex-claude-desktop-bridge'), linkType);
  assert.match(stateDirectoryWarning(realStateDir2, { homeDir: homeDir2 }), /codex-claude-desktop-bridge/);
});

test('R8 C8-P2-3: NODE_OPTIONS splits strictly on ASCII space (0x20), never on tab or NBSP', () => {
  // 1. \t and \u00a0 inside --tls-keylog=... or its separate value keep the argument whole (no stray token left behind).
  for (const sep of ['\t', '\u00a0']) {
    const inlineFlag = `--tls-keylog=/tmp/a${sep}b --max-old-space-size=4096`;
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: inlineFlag }), true);
    assert.deepEqual(scrubChildEnv({ NODE_OPTIONS: inlineFlag, KEEP: '1' }), {
      NODE_OPTIONS: '--max-old-space-size=4096',
      KEEP: '1',
    });

    const splitFlag = `--tls-keylog /tmp/a${sep}b --max-old-space-size=4096`;
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: splitFlag }), true);
    assert.deepEqual(scrubChildEnv({ NODE_OPTIONS: splitFlag, KEEP: '1' }), {
      NODE_OPTIONS: '--max-old-space-size=4096',
      KEEP: '1',
    });

    // 2. \t and \u00a0 do NOT split a safe flag value into a bogus --trace-tls / --tls-keylog token.
    const gluedSafe = `--require=/tmp/a${sep}--trace-tls --max-old-space-size=4096`;
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: gluedSafe }), false);
    assert.deepEqual(scrubChildEnv({ NODE_OPTIONS: gluedSafe, KEEP: '1' }), {
      NODE_OPTIONS: gluedSafe,
      KEEP: '1',
    });

    // 3. Leading/trailing \t or \u00a0 are part of the token (not delimiters), unlike ASCII space ' '.
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: `${sep}--trace-tls` }), false);
    assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: `--trace-tls${sep}` }), false);
    assert.deepEqual(scrubChildEnv({ NODE_OPTIONS: `${sep}--trace-tls`, KEEP: '1' }), {
      NODE_OPTIONS: `${sep}--trace-tls`,
      KEEP: '1',
    });
  }

  // ASCII space still splits normally.
  assert.equal(hasUnsafeNodeDebug({ NODE_OPTIONS: '   --trace-tls   ' }), true);
  assert.deepEqual(scrubChildEnv({ NODE_OPTIONS: '  --trace-tls  --max-old-space-size=2048  ', KEEP: '1' }), {
    NODE_OPTIONS: '--max-old-space-size=2048',
    KEEP: '1',
  });
});

test('R9 C7-P2-7: async allocateOrder and call-store.recordMessage yield asynchronously without Atomics.wait while sync allocateOrder stays synchronous', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'r9-async-order' });
  const clockFile = path.join(setup.stateDir, 'order', 'clock.json');
  const altClock = path.join(setup.root, 'r9-alt-clock.json');

  // 1. Synchronous allocateOrder still returns a number directly (not a Promise).
  const firstOrder = allocateOrder(session);
  assert.equal(typeof firstOrder, 'number');
  fs.writeFileSync(altClock, `${firstOrder + 50}\n`);

  // 2. Async allocateOrder with withStateLockAsync retries STATE_CHANGED without calling Atomics.wait and keeps event loop responsive.
  {
    let atomicsWaits = 0;
    const origWait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (...args) => { atomicsWaits++; return origWait.apply(Atomics, args); });
    const origLstat = fs.lstatSync;
    let swapHits = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === clockFile && opts?.bigint && ++swapHits <= 5) return origLstat(altClock, opts);
      return origLstat(target, opts);
    });
    let ticks = 0;
    const heartbeat = setInterval(() => { ticks++; }, 5);
    try {
      const nextOrder = await allocateOrder(session, { lock: withStateLockAsync, save: calls.saveJson });
      assert.ok(nextOrder > firstOrder);
      assert.equal(swapHits, 7, '5 failed pre-open checks + before/after checks on 6th attempt');
      assert.equal(atomicsWaits, 0, 'async allocateOrder must never block event loop with Atomics.wait');
      assert.ok(ticks >= 2, `event loop timers must tick during async clock retries (got ${ticks})`);
    } finally {
      clearInterval(heartbeat);
      fs.lstatSync.mock.restore();
      Atomics.wait.mock.restore();
    }
  }

  // 3. call-store.recordMessage retries Windows sharing errors on clock.json asynchronously without Atomics.wait.
  if (process.platform === 'win32') {
    let atomicsWaits = 0;
    const origWait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (...args) => { atomicsWaits++; return origWait.apply(Atomics, args); });
    const origOpen = fs.openSync;
    let sharingHits = 0;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === clockFile && ++sharingHits <= 3) {
        throw Object.assign(new Error('Defender scan on clock.json'), { code: 'EBUSY' });
      }
      return origOpen(target, ...args);
    });
    let ticks = 0;
    const heartbeat = setInterval(() => { ticks++; }, 5);
    try {
      const recorded = await calls.recordMessage(session, {
        id: 'r9-async-win-sharing',
        direction: 'to_claude',
        message: 'Async clock retry under Windows sharing contention.',
      });
      assert.equal(recorded.created, true);
      assert.equal(sharingHits, 4);
      assert.equal(atomicsWaits, 0, 'call-store.recordMessage must never invoke Atomics.wait on clock.json contention');
      assert.ok(ticks >= 2, `event loop must remain responsive during Windows sharing retries (got ${ticks})`);
    } finally {
      clearInterval(heartbeat);
      fs.openSync.mock.restore();
      Atomics.wait.mock.restore();
    }
  }

  // 4. Signal abort and call deadline interrupt async clock retries immediately with ABORT_ERR / BRIDGE_DEADLINE (never state_unavailable).
  {
    const origLstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === clockFile && opts?.bigint) return origLstat(altClock, opts);
      return origLstat(target, opts);
    });
    let atomicsWaits = 0;
    const origWait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (...args) => { atomicsWaits++; return origWait.apply(Atomics, args); });
    try {
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 35);
      const t0 = performance.now();
      try {
        await assert.rejects(
          allocateOrder(session, { lock: withStateLockAsync, save: calls.saveJson, signal: controller.signal }),
          { code: 'ABORT_ERR' },
        );
      } finally { clearTimeout(abortTimer); }
      assert.ok(performance.now() - t0 < 400, 'abort must interrupt async clock retry well before 1000ms timeout');

      const call = startCall({ deadlineMs: 45 });
      const t1 = performance.now();
      try {
        await assert.rejects(
          allocateOrder(session, { lock: withStateLockAsync, save: calls.saveJson, signal: call.signal }),
          { code: 'BRIDGE_DEADLINE' },
        );
      } finally { call.dispose(); }
      assert.ok(performance.now() - t1 < 400, 'call deadline must interrupt async clock retry well before 1000ms timeout');
      assert.equal(atomicsWaits, 0);
      assert.equal(fs.existsSync(path.join(setup.stateDir, 'order', 'state.lock')), false, 'order lock must be released after abort/deadline');
    } finally {
      fs.lstatSync.mock.restore();
      Atomics.wait.mock.restore();
    }
  }

  // 5. Custom async pause option enters async mode even with a custom lock wrapper.
  {
    const origLstat = fs.lstatSync;
    let swapHits = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === clockFile && opts?.bigint && ++swapHits <= 2) return origLstat(altClock, opts);
      return origLstat(target, opts);
    });
    const pauses = [];
    try {
      const promise = allocateOrder(session, {
        lock: (_, fn) => fn(),
        pause: async ms => { pauses.push(ms); },
      });
      assert.equal(typeof promise?.then, 'function');
      const order = await promise;
      assert.ok(order > firstOrder);
      assert.equal(pauses.length, 2);
      assert.ok(pauses.every(ms => ms > 0 && ms <= 25));
    } finally {
      fs.lstatSync.mock.restore();
    }
  }
});

test('R10 C7-P2-2: readBoundedJson converts openSync ELOOP and EISDIR TOCTOU swaps into invalid(entry) without leaking OS errors or paths', async t => {
  const setup = await fixture(t);
  const file = path.join(setup.root, 'toctou-target.json');
  fs.writeFileSync(file, JSON.stringify({ ok: true }));

  // 1. Direct readBoundedJson converts ELOOP and EISDIR into invalid('entry'), while rethrowing other openSync errors untouched.
  for (const code of ['ELOOP', 'EISDIR']) {
    const origOpen = fs.openSync;
    const phases = [];
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === file) throw Object.assign(new Error(`${code}: swapped ${file}`), { code, path: file });
      return origOpen(target, ...args);
    });
    try {
      assert.throws(
        () => readBoundedJson(file, 4096, {
          invalid(phase) {
            phases.push(phase);
            return Object.assign(new Error(`sanitized:${phase}`), { reason: 'state_unavailable' });
          },
          validate: v => v,
        }),
        err => err.message === 'sanitized:entry' && err.reason === 'state_unavailable',
      );
      assert.deepEqual(phases, ['entry']);
    } finally {
      fs.openSync.mock.restore();
    }
  }
  {
    const origOpen = fs.openSync;
    const otherErr = Object.assign(new Error('transient io failure'), { code: 'EIO' });
    let invalidCalls = 0;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === file) throw otherErr;
      return origOpen(target, ...args);
    });
    try {
      assert.throws(
        () => readBoundedJson(file, 4096, {
          invalid() { invalidCalls++; return new Error('should not convert EIO'); },
          validate: v => v,
        }),
        err => err === otherErr,
      );
      assert.equal(invalidCalls, 0);
    } finally {
      fs.openSync.mock.restore();
    }
  }

  // 2. End-to-end readSession and allocateOrder (sync + async) fail closed with state_unavailable and never leak OS error or path.
  const session = createSession({ ...setup, threadId: 'r10-toctou-open' });
  allocateOrder(session);
  const clockFile = path.join(setup.stateDir, 'order', 'clock.json');
  for (const code of ['ELOOP', 'EISDIR']) {
    const origOpen = fs.openSync;
    let stateOpenHits = 0;
    let clockOpenHits = 0;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === session.stateFile) {
        stateOpenHits++;
        throw Object.assign(new Error(`${code}: swapped ${session.stateFile}`), { code, path: session.stateFile });
      }
      if (target === clockFile) {
        clockOpenHits++;
        throw Object.assign(new Error(`${code}: swapped ${clockFile}`), { code, path: clockFile });
      }
      return origOpen(target, ...args);
    });
    try {
      assert.throws(
        () => readSession(session),
        err => err.reason === 'state_unavailable' && !err.message.includes(code) && !err.message.includes(session.stateFile),
      );
      assert.equal(stateOpenHits, 1, `readSession must fail closed immediately on ${code} without retrying`);

      assert.throws(
        () => allocateOrder(session),
        err => err.reason === 'state_unavailable' && !err.message.includes(code) && !err.message.includes(clockFile),
      );
      assert.equal(clockOpenHits, 1, `sync allocateOrder must fail closed immediately on ${code} without retrying`);

      await assert.rejects(
        allocateOrder(session, { lock: withStateLockAsync, save: calls.saveJson }),
        err => err.reason === 'state_unavailable' && !err.message.includes(code) && !err.message.includes(clockFile),
      );
      assert.equal(clockOpenHits, 2, `async allocateOrder must fail closed immediately on ${code} without retrying`);
    } finally {
      fs.openSync.mock.restore();
    }
  }
});

test('R11 C7-P2-2 & C8-P2-1: syncParentDirSync fsyncs parent dir on POSIX after atomic rename in replaceTextSync and saveJson, swallows errors, and no-ops on win32', async t => {
  const setup = await fixture(t);
  const targetDir = path.join(setup.root, 'durability');
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, 'state.json');
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const setPlatform = value => Object.defineProperty(process, 'platform', { value, configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));

  // 1. On win32, syncParentDirSync is a no-op (never opens or fsyncs parent directory).
  {
    setPlatform('win32');
    let opens = 0;
    let fsyncs = 0;
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === targetDir) opens++;
      return origOpen(target, ...args);
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      fsyncs++;
      return origFsync(fd);
    });
    syncParentDirSync(targetFile);
    assert.deepEqual([opens, fsyncs], [0, 0]);
    t.mock.restoreAll();
  }

  // 2. On POSIX, replaceTextSync and call-store saveJson call openSync(dir) -> fsyncSync(fd) -> closeSync(fd) immediately after renameSync.
  {
    setPlatform('darwin');
    const fakeFd = 424242;
    const expectedFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0);
    const events = [];
    const origRename = fs.renameSync;
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origClose = fs.closeSync;

    t.mock.method(fs, 'renameSync', (src, dst) => {
      events.push(['rename', dst]);
      return origRename(src, dst);
    });
    t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
      if (target === targetDir) {
        events.push(['open', target, flags]);
        return fakeFd;
      }
      return origOpen(target, flags, ...rest);
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      if (fd === fakeFd) {
        events.push(['fsync', fd]);
        return;
      }
      return origFsync(fd);
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fd === fakeFd) {
        events.push(['close', fd]);
        return;
      }
      return origClose(fd);
    });

    replaceTextSync(targetFile, '{"ok":1}\n');
    assert.deepEqual(events, [
      ['rename', targetFile],
      ['open', targetDir, expectedFlags],
      ['fsync', fakeFd],
      ['close', fakeFd],
    ]);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"ok":1}\n');

    events.length = 0;
    await calls.saveJson(targetFile, { ok: 2 });
    assert.deepEqual(events, [
      ['rename', targetFile],
      ['open', targetDir, expectedFlags],
      ['fsync', fakeFd],
      ['close', fakeFd],
    ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(targetFile, 'utf8')), { ok: 2 });
    t.mock.restoreAll();
  }

  // 3. Best-effort error swallowing: openSync or fsyncSync failures never fail a committed rename, and fd still closes in finally.
  {
    setPlatform('linux');
    const fakeFd = 525252;
    let closed = 0;
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origClose = fs.closeSync;

    // 3a. fsyncSync throws EINVAL -> swallowed, fd still closed, file committed.
    t.mock.method(fs, 'openSync', (target, ...args) => (target === targetDir ? fakeFd : origOpen(target, ...args)));
    t.mock.method(fs, 'fsyncSync', fd => {
      if (fd === fakeFd) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      return origFsync(fd);
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fd === fakeFd) { closed++; return; }
      return origClose(fd);
    });
    assert.doesNotThrow(() => replaceTextSync(targetFile, '{"ok":3}\n'));
    assert.equal(closed, 1);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"ok":3}\n');

    await assert.doesNotReject(calls.saveJson(targetFile, { ok: 4 }));
    assert.equal(closed, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(targetFile, 'utf8')), { ok: 4 });
    t.mock.restoreAll();

    // 3b. openSync throws EACCES -> swallowed, closeSync not called, file committed.
    closed = 0;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === targetDir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return origOpen(target, ...args);
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fd === fakeFd) { closed++; return; }
      return origClose(fd);
    });
    assert.doesNotThrow(() => replaceTextSync(targetFile, '{"ok":5}\n'));
    assert.equal(closed, 0);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"ok":5}\n');
    t.mock.restoreAll();
  }
});

test('R13 C7-P2-2: call-store saveJson checks stop signal/deadline in catch before rethrowing Windows sharing errors', async t => {
  const setup = await fixture(t);
  const targetDir = path.join(setup.root, 'save-json-stop');
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(targetDir, 0o700);
  const targetFile = path.join(targetDir, 'state.json');

  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));

  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    // 1. Expired monotonic deadline (even before abort timer fires) must not be masked by raw sharing error at >= until.
    let monoNow = 20_000;
    t.mock.method(performance, 'now', () => monoNow);
    const call = startCall({ deadlineMs: 500 });
    const origRename = fs.renameSync;
    const sharingErr = Object.assign(new Error(`sharing ${code}`), { code });
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (dst === targetFile) {
        monoNow += 1500; // Crosses both saveJson's 1000ms until and the 500ms call deadline.
        throw sharingErr;
      }
      return origRename(src, dst);
    });
    try {
      await assert.rejects(
        calls.saveJson(targetFile, { ok: 1 }, { signal: call.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.deepEqual(fs.readdirSync(targetDir), [], 'temp file must be cleaned up on deadline');
    } finally {
      call.dispose();
      fs.renameSync.mock.restore();
      performance.now.mock.restore();
    }

    // 2. Abort during renameSync past until throws ABORT_ERR instead of raw sharing error.
    monoNow = 30_000;
    t.mock.method(performance, 'now', () => monoNow);
    const controller = new AbortController();
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (dst === targetFile) {
        monoNow += 1500;
        controller.abort();
        throw sharingErr;
      }
      return origRename(src, dst);
    });
    try {
      await assert.rejects(
        calls.saveJson(targetFile, { ok: 2 }, { signal: controller.signal }),
        { code: 'ABORT_ERR' },
      );
      assert.deepEqual(fs.readdirSync(targetDir), [], 'temp file must be cleaned up on abort');
    } finally {
      fs.renameSync.mock.restore();
      performance.now.mock.restore();
    }
  }

  // 3. Contrast: with no stop/deadline, persistent sharing error past until still propagates untouched.
  {
    let monoNow = 40_000;
    t.mock.method(performance, 'now', () => monoNow);
    const origRename = fs.renameSync;
    const sharingErr = Object.assign(new Error('still busy'), { code: 'EBUSY' });
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (dst === targetFile) {
        monoNow += 1500;
        throw sharingErr;
      }
      return origRename(src, dst);
    });
    try {
      await assert.rejects(calls.saveJson(targetFile, { ok: 3 }), err => err === sharingErr);
      assert.deepEqual(fs.readdirSync(targetDir), []);
    } finally {
      fs.renameSync.mock.restore();
      performance.now.mock.restore();
    }
  }
});

test('R13 C7-P2-4: stateDirectoryPrivacyWarning uses throwIfStopped at entry, after PowerShell run, and in catch', async t => {
  const setup = await fixture(t);
  const stateDir = path.join(setup.root, 'privacy-state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(stateDir, 0o700);
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));

  // 1. POSIX entry check: pre-aborted (including custom reason) and expired deadline throw normalized stop errors.
  {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const c1 = new AbortController();
    c1.abort('raw-string-reason');
    await assert.rejects(stateDirectoryPrivacyWarning(stateDir, { signal: c1.signal }), { code: 'ABORT_ERR' });

    const c2 = new AbortController();
    c2.abort();
    await assert.rejects(stateDirectoryPrivacyWarning(stateDir, { signal: c2.signal }), { code: 'ABORT_ERR' });

    const call = startCall({ deadlineMs: 0 });
    try {
      await assert.rejects(
        stateDirectoryPrivacyWarning(stateDir, { signal: call.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      call.dispose();
    }
    Object.defineProperty(process, 'platform', origPlatformDesc);
  }

  // 2. Windows entry, post-run, and catch checks via mocked execFile (cross-platform without spawning PowerShell).
  {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let execCalls = 0;
    let nextExecBehavior;
    const origExecFile = childProcess.execFile;
    // Plain function replacement avoids inheriting Node's internal [util.promisify.custom] from execFile.
    childProcess.execFile = (file, args, options, callback) => {
      execCalls++;
      const cb = typeof options === 'function' ? options : callback;
      return nextExecBehavior(cb, { file, args, options });
    };
    syncBuiltinESMExports();
    try {
      const { stateDirectoryPrivacyWarning: winPrivacyWarning } = await import('../lib/state-directory.mjs?r13-privacy');

      // 2a. Pre-aborted with raw custom reason -> normalized ABORT_ERR at entry without spawning PowerShell.
      const cRaw = new AbortController();
      cRaw.abort('raw-abort-reason');
      await assert.rejects(winPrivacyWarning(stateDir, { signal: cRaw.signal }), { code: 'ABORT_ERR' });
      assert.equal(execCalls, 0);

      // 2b. Expired-but-unaborted monotonic deadline -> CallDeadlineError at entry without spawning PowerShell.
      let monoNow = 60_000;
      t.mock.method(performance, 'now', () => monoNow);
      const entryCall = startCall({ deadlineMs: 5000 });
      monoNow += 6000; // Monotonic clock past deadline while abort timer has not fired.
      try {
        await assert.rejects(
          winPrivacyWarning(stateDir, { signal: entryCall.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
        assert.equal(execCalls, 0);
      } finally {
        entryCall.dispose();
        performance.now.mock.restore();
      }

      // 2c. Post-await run(): deadline expires before PowerShell returns 'clear' -> CallDeadlineError (not undefined).
      monoNow = 70_000;
      t.mock.method(performance, 'now', () => monoNow);
      const postRunCall = startCall({ deadlineMs: 5000 });
      nextExecBehavior = cb => {
        monoNow += 6000;
        cb(null, { stdout: 'clear\n', stderr: '' });
      };
      try {
        await assert.rejects(
          winPrivacyWarning(stateDir, { signal: postRunCall.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
        assert.equal(execCalls, 1);
      } finally {
        postRunCall.dispose();
        performance.now.mock.restore();
      }

      // 2d. Catch block: abort with custom reason -> normalized ABORT_ERR (not raw reason or warning string).
      const cCatch = new AbortController();
      nextExecBehavior = cb => {
        cCatch.abort('custom-catch-reason');
        cb(Object.assign(new Error('probe aborted'), { code: 'ABORT_ERR' }));
      };
      await assert.rejects(winPrivacyWarning(stateDir, { signal: cCatch.signal }), { code: 'ABORT_ERR' });
      assert.equal(execCalls, 2);

      // 2e. Catch block: monotonic deadline expires before timer fires when probe fails -> CallDeadlineError (not fallback warning).
      monoNow = 80_000;
      t.mock.method(performance, 'now', () => monoNow);
      const catchCall = startCall({ deadlineMs: 5000 });
      nextExecBehavior = cb => {
        monoNow += 6000;
        cb(Object.assign(new Error('descriptor read failed'), { code: 11 }));
      };
      try {
        await assert.rejects(
          winPrivacyWarning(stateDir, { signal: catchCall.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
        assert.equal(execCalls, 3);
      } finally {
        catchCall.dispose();
        performance.now.mock.restore();
      }
    } finally {
      childProcess.execFile = origExecFile;
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', origPlatformDesc);
    }
  }
});
