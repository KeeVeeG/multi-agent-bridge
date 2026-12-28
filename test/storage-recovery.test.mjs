import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createSession, ledgerAt, lookupMessage, recordMessage, getMessages, readSession, finishMessage, updateSession, withStateLock, withStateLockAsync, interruptedSend } from '../lib/store.mjs';
import { defaultStateDir, ensureStateDirectory, resolveStateDirectory } from '../lib/state-directory.mjs';
import * as calls from '../lib/call-store.mjs';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { nativeFixture } from './native-helpers.mjs';
import { startCall } from '../lib/call-time.mjs';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

async function setup(t) {
  const root = await nativeFixture(t), owner = { ...root, threadId: randomUUID() };
  const session = createSession(owner);
  const draft = { id: 'test-id', direction: 'to_claude', message: 'example', route: { from: { kind: 'codex', id: owner.threadId }, to: { kind: 'claude', id: 'peer' } } };
  return { owner, session, draft };
}

for (const status of ['submitted', 'failed']) test(`a known ${status} receipt survives a full disk and repairs only its own attempt`, async t => {
  const { owner, session, draft } = await setup(t);
  const { message } = await calls.recordMessage(session, draft);
  const terminal = { status, route: draft.route, ...(status === 'failed' ? { reason: 'target_unavailable' } : { receipt: { status: 'written' } }) };
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (a, b) => {
    if (b === session.stateFile) throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    return rename(a, b);
  });
  await assert.rejects(calls.finishMessage(session, draft.id, { ...terminal, attemptId: message.attemptId }), { code: 'ENOSPC' });
  calls.retainSettlement(session, message, terminal);
  const read = () => lookupMessage(owner, draft).prior;
  await assert.rejects(calls.repairSettlement(session, read()), e => {
    assert.equal(e.outcome.delivered, status === 'submitted'); assert.equal(e.outcome.record.status, 'sending');
    assert.equal(e.outcome.retry, status === 'submitted' ? 'no' : 'inspect'); return true;
  });
  assert.equal(read().status, 'sending');
  fault.mock.restore();
  const recovered = await calls.repairSettlement(session, read());
  assert.equal(recovered.retryable, status === 'failed'); assert.equal(read().status, status);
  assert.equal(read().attemptId, message.attemptId);
  if (status === 'submitted') assert.deepEqual(read().receipt, terminal.receipt);
  if (status === 'failed') {
    const next = await calls.recordMessage(session, { ...draft, retryFailed: true });
    assert.notEqual(next.message.attemptId, message.attemptId);
    calls.retainSettlement(session, message, terminal);
    assert.equal((await calls.repairSettlement(session, read())).status, 'sending');
    await assert.rejects(calls.finishMessage(session, draft.id, { ...terminal, attemptId: message.attemptId }), { reason: 'state_unavailable' });
    assert.equal(read().status, 'sending');
  }
});

test('an invalid row cannot free a key, impersonate a different message, or hide healthy siblings', async t => {
  const { owner, session, draft } = await setup(t);
  recordMessage(session, draft); recordMessage(session, { ...draft, id: 'healthy' });
  updateSession(session, s => { Object.values(s.messages).find(r => r.id === draft.id).id = 'wrong-id'; s.messages.broken = null; });
  const before = fs.readFileSync(session.stateFile);
  const invalid = { reason: 'state_unavailable', outcome: { delivered: 'unknown', retry: 'inspect', reason: 'state_unavailable' } };
  assert.throws(() => lookupMessage(owner, draft), invalid);
  assert.throws(() => recordMessage(session, draft), invalid);
  assert.throws(() => finishMessage(session, draft.id, { route: draft.route, status: 'submitted' }), invalid);
  const { rows, issues } = await calls.listMessages(session, 20, draft.route.from);
  assert.deepEqual(rows.map(r => r.id), ['healthy']); assert.deepEqual(issues, [{ source: 'ledger', reason: 'state_unavailable' }]);
  assert.deepEqual(fs.readFileSync(session.stateFile), before);
  fs.writeFileSync(session.stateFile, '{"x":"fixture-private-content",@@}');
  assert.throws(() => lookupMessage(owner, draft), e => e.reason === 'state_unavailable' && !e.message.includes('fixture-private-content') && /doctor/.test(e.message));
});

test('invalid UTF-16 cannot alias an owner or be delivered as replacement text', async t => {
  const { owner, session, draft } = await setup(t);
  createSession({ ...owner, threadId: '�' });
  assert.throws(() => ledgerAt({ ...owner, threadId: '\ud800' }), { reason: 'caller_invalid' });
  assert.throws(() => recordMessage(session, { ...draft, message: '\udc00' }), { reason: 'invalid_argument' });
  const context = { env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, stateDir: owner.stateDir, metadata: { 'openai/threadId': owner.threadId } };
  await assert.rejects(executeBridgeTool('send', { app: 'claude', target_id: 'peer', message: '\ud800' }, context), { reason: 'invalid_argument' });
  assert.deepEqual(getMessages(session), []);
});

test('wall steps do not move a recent attempt out of the latest page or prove it abandoned', async t => {
  const { session, draft } = await setup(t);
  const wall = Date.now(); let time = wall + 3600_000;
  t.mock.method(Date, 'now', () => time);
  recordMessage(session, draft); time -= 7200_000;
  const later = recordMessage(session, { ...draft, id: 'later' });
  assert.equal(later.message.createdAt, time); assert.equal(getMessages(session, 1)[0].id, 'later');
  time += 7200_000; assert.equal(getMessages(session, 1)[0].status, 'sending');
  updateSession(session, state => { Object.values(state.messages).find(r => r.id === 'later').startedTick -= 61_000; });
  assert.equal(getMessages(session, 1)[0].status, 'uncertain');
});

for (const guard of [false, true]) test(`restore ${guard ? 'recovery' : 'main'} lock release after a read-only interval without repeating any mutation`, async t => {
  const { session } = await setup(t); const lock = path.join(session.dir, 'state.lock'), recovery = lock + '.recovery';
  if (guard) fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: 'dead' }));
  const unlink = fs.unlinkSync; let count = 0, denied = true;
  t.mock.method(fs, 'unlinkSync', file => {
    if (denied && (file === lock || file === recovery)) throw Object.assign(new Error('temporary read-only state'), { code: 'EROFS' });
    return unlink(file);
  });
  const change = () => withStateLockAsync(session.dir, () => ++count);
  if (guard) await assert.rejects(change(), { code: 'EROFS' }); else assert.equal(await change(), 1);
  assert.ok(fs.existsSync(guard ? recovery : lock)); denied = false;
  assert.equal(await change(), guard ? 1 : 2);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(recovery));
});

test('an exact Windows start token mismatch under five seconds is rechecked before taking the lock', { skip: process.platform !== 'win32' }, async t => {
  const { session } = await setup(t); const lock = path.join(session.dir, 'state.lock');
  const original = JSON.stringify({ pid: process.pid, token: 'fixture', procStartFt: '133700000000000010' });
  fs.writeFileSync(lock, original); let reads = 0;
  const probe = () => { reads++; return reads === 1 ? '133700000000000011' : '133700000000000010'; };
  await assert.rejects(withStateLockAsync(session.dir, () => assert.fail('stale first result must not rob the new owner'), { probe, waitMs: 1, now: () => reads > 2 ? 2 : 0 }), { reason: 'state_busy' });
  assert.equal(fs.readFileSync(lock, 'utf8'), original);
  await withStateLockAsync(session.dir, () => {}, { probe: () => '133700000000000011' });
  assert.ok(!fs.existsSync(lock));
});

test('a cancelled reservation queued to the storage worker cannot commit its key', async t => {
  const { session, draft } = await setup(t), controller = new AbortController();
  updateSession(session, state => { state.legacyPadding = 'x'.repeat(600_000); });
  const original = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, 'postMessage', function(message, ...rest) {
    if (message.method === 'record') controller.abort(); // after cross-version lock and parent preflight
    return original.call(this, message, ...rest);
  });
  await assert.rejects(calls.recordMessage(session, draft, { signal: controller.signal }), { code: 'ABORT_ERR' });
  assert.deepEqual(readSession(session).messages, {});
});

test('a released-writer replacement invalidates a warm large-ledger snapshot', async t => {
  const { owner, session, draft } = await setup(t);
  recordMessage(session, draft); updateSession(session, state => { state.legacyPadding = 'x'.repeat(600_000); });
  const first = await calls.lookupMessage(owner, draft);
  assert.equal(first.prior.status, 'sending');
  finishMessage(session, draft.id, { route: draft.route, status: 'submitted' }); // ordinary full schema-1 replacement
  const second = await calls.lookupMessage(owner, draft);
  assert.equal(second.prior.status, 'submitted');
  assert.equal((await calls.recordMessage(session, draft)).created, false);
  assert.equal(readSession(session).legacyPadding.length, 600_000);
});

test('rollback preserves bidirectional page boundaries and catalog recency while showing the real civil time', async t => {
  const { owner, session, draft } = await setup(t);
  const { getBridgeConversation } = await import('../lib/bridge-history.mjs');
  const { listClaudeConversations } = await import('../lib/providers/claude/history.mjs');
  const opts = { stateDir: owner.stateDir, ownerThreadId: owner.threadId,
    registryDir: path.join(owner.root, 'absent'), projectsDir: path.join(owner.root, 'absent-projects') };
  const sessionId = randomUUID(), other = randomUUID(); let wall = Date.now();
  const recipient = id => ({ kind: 'claude', id });
  const incoming = createSession({ ...owner, threadId: `claude:${sessionId}` });
  t.mock.method(Date, 'now', () => wall);
  const send = id => recordMessage(session, { ...draft, id, route: { from: draft.route.from, to: recipient(id) } });
  send(sessionId); send(other); wall -= 3_600_000;
  recordMessage(incoming, { ...draft, direction: 'to_codex', route: { from: recipient(sessionId), to: draft.route.from } });
  const page = await getBridgeConversation({ ...opts, sessionId, limit: 1, historyOrder: 'commit' });
  assert.deepEqual(page.messages.map(m => [m.direction, m.created_at]), [['to_codex', wall]]);
  const older = await getBridgeConversation({ ...opts, sessionId, cursor: page.next_cursor });
  assert.deepEqual(older.messages.map(m => m.id), [sessionId]);
  const legacyBoundary = JSON.parse(Buffer.from(page.next_cursor, 'base64url'));
  assert.equal(legacyBoundary.v, 2); legacyBoundary.v = 1; legacyBoundary.at = wall;
  const oldCursor = Buffer.from(JSON.stringify(legacyBoundary)).toString('base64url');
  assert.deepEqual((await getBridgeConversation({ ...opts, sessionId, cursor: oldCursor })).messages.map(m => m.id), []);
  const catalog = await listClaudeConversations(opts);
  assert.deepEqual(catalog.conversations.map(c => c.session_id), [sessionId, other]);
  assert.equal(catalog.conversations[0].last_contact_at, wall);
});

test('doctor distinguishes unsupported hard links from an unusable state selector without publishing', async t => {
  const { owner } = await setup(t);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('fixture volume'), { code: 'ENOTSUP' }); });
  const result = await executeBridgeTool('bridge_doctor', {}, { env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, stateDir: owner.stateDir,
    registryDir: path.join(owner.root, 'no-registry'), parentPid: 2147483647 });
  assert.match(result.checks.find(c => c.name === 'state_directory').detail, /hard links/);
  assert.deepEqual(result.issues.find(c => c.check === 'state_directory'), { check: 'state_directory', status: 'fail', reason: 'state_unavailable' });
  assert.deepEqual(result.diagnosis, { reason: 'state_unavailable',
    next_action: 'Check the configured state directory’s location, write access and hard-link support.' });
  assert.ok(!fs.readdirSync(owner.stateDir).some(n => n.startsWith('.link-check-')));
  const notDirectory = path.join(owner.root, 'file'); fs.writeFileSync(notDirectory, 'fixture');
  const invalid = await executeBridgeTool('bridge_doctor', {}, { env: { MULTI_AGENT_BRIDGE_STATE_DIR: notDirectory } });
  assert.equal(invalid.ready, false); assert.equal(invalid.issues[0].reason, 'state_unavailable');
  assert.deepEqual(invalid.diagnosis, { reason: 'state_unavailable',
    next_action: 'Check that all apps select the same usable shared state directory.' });
  assert.ok(!JSON.stringify(invalid).includes(notDirectory));
});

test('rearming an older failed delivery does not jump across an issued page cursor', async t => {
  const { owner, session, draft } = await setup(t);
  const sessionId = randomUUID(), route = { ...draft.route, to: { kind: 'claude', id: sessionId } };
  const { getBridgeConversation } = await import('../lib/bridge-history.mjs');
  const options = { stateDir: owner.stateDir, ownerThreadId: owner.threadId, sessionId, limit: 1, historyOrder: 'commit' };
  recordMessage(session, { ...draft, route });
  finishMessage(session, draft.id, { route, status: 'failed', reason: 'target_unavailable' });
  recordMessage(session, { ...draft, route, id: 'latest' });
  const first = await getBridgeConversation(options);
  assert.equal(first.messages[0].id, 'latest');
  const retry = recordMessage(session, { ...draft, route, retryFailed: true });
  assert.equal(retry.retried, true);
  assert.deepEqual((await getBridgeConversation({ ...options, cursor: first.next_cursor })).messages.map(r => r.id), [draft.id]);
});

test('doctor reports dead sender and manual recovery owners without changing locks', async t => {
  const { owner, session } = await setup(t);
  const manual = path.join(owner.stateDir, 'manual', session.key); fs.mkdirSync(manual, { recursive: true });
  const contents = JSON.stringify({ pid: 2147483647, token: 'fixture-only' });
  for (const dir of [session.dir, manual]) for (const lock of ['state.lock', 'state.lock.recovery']) fs.writeFileSync(path.join(dir, lock), contents);
  const report = await executeBridgeTool('bridge_doctor', {}, { stateDir: owner.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': owner.threadId }, registryDir: path.join(owner.root, 'absent') });
  const sender = report.checks.find(c => c.name === 'sender_lock');
  assert.equal(sender.status, 'fail');
  assert.match(sender.detail, /back up.*offline lock recovery/i);
  assert.deepEqual(report.checks.find(c => c.name === 'manual_lock'), { name: 'manual_lock', status: 'fail',
    detail: 'Recovery was interrupted and its owner no longer runs.' });
  assert.deepEqual(report.diagnosis, { reason: 'state_unavailable',
    next_action: 'Consult docs/REFERENCE.md’s shared-state lock recovery guidance before sending.' });
  for (const dir of [session.dir, manual]) for (const lock of ['state.lock', 'state.lock.recovery']) assert.equal(fs.readFileSync(path.join(dir, lock), 'utf8'), contents);
});

test('R4O01: a recovery guard with no order lock does not block an acquisition or prescribe offline migration', async t => {
  const { owner } = await setup(t), dir = path.join(owner.stateDir, 'order'); fs.mkdirSync(dir, { recursive: true });
  const guard = path.join(dir, 'state.lock.recovery'), bytes = JSON.stringify({ pid: 2147483647, token: 'stopped-reaper' });
  fs.writeFileSync(guard, bytes);
  const doctor = () => executeBridgeTool('bridge_doctor', {}, { stateDir: owner.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': owner.threadId }, registryDir: path.join(owner.root, 'absent') });
  const check = report => { const lock = report.checks.find(c => c.name === 'order_lock');
    assert.equal(lock?.status, 'pass'); assert.match(lock.detail, /no owner lock/i); assert.doesNotMatch(lock.detail, /quit both|offline recovery/i);
    assert.notEqual(report.diagnosis?.reason, 'state_unavailable'); assert.equal(fs.readFileSync(guard, 'utf8'), bytes); };
  check(await doctor());
  assert.equal(await withStateLockAsync(dir, () => 'acquired'), 'acquired');
  check(await doctor());
  fs.writeFileSync(path.join(dir, 'state.lock'), bytes);
  await assert.rejects(withStateLockAsync(dir, () => assert.fail('no takeover')), { code: 'LOCK_RECOVERY_INTERRUPTED' });
  const blocked = await doctor(); assert.equal(blocked.checks.find(c => c.name === 'order_lock').status, 'fail');
  assert.equal(blocked.diagnosis?.reason, 'state_unavailable'); assert.equal(fs.readFileSync(guard, 'utf8'), bytes);
});

test('TL04: a manual-only recovery lock is observed without diagnosing a primary sender failure', async t => {
  const { owner, session } = await setup(t), manual = path.join(owner.stateDir, 'manual', session.key);
  fs.mkdirSync(manual, { recursive: true });
  for (const name of ['state.lock', 'state.lock.recovery']) fs.writeFileSync(path.join(manual, name), '{"pid":2147483647}');
  const report = await executeBridgeTool('bridge_doctor', {}, { stateDir: owner.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': owner.threadId }, registryDir: path.join(owner.root, 'absent') });
  assert.equal(report.checks.find(entry => entry.name === 'manual_lock')?.status, 'fail');
  assert.notEqual(report.diagnosis?.reason, 'state_unavailable');
});

test('SP08: a replay blocked by a held ledger lock answers its known handoff within the call budget', async t => {
  const { owner, session, draft } = await setup(t);
  const { message } = await calls.recordMessage(session, draft);
  calls.retainSettlement(session, message, { status: 'submitted', route: draft.route, receipt: { status: 'written' } });
  let release; const locked = new Promise(resolve => { release = resolve; });
  let entered; const holding = new Promise(resolve => { entered = resolve; });
  const held = withStateLockAsync(session.dir, () => { entered(); return locked; });
  await holding;
  // Drive the real settlement race in virtual time. A delayed Windows
  // event loop may deliver the 300 ms wakeup after the 400 ms wall clock.
  let now = Math.ceil(performance.now());
  const clock = t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = startCall({ deadlineMs: 400 });
  try {
    let completed = false;
    const reply = assert.rejects(executeBridgeTool('send', { app: 'claude', target_id: 'peer', message: draft.message, message_id: draft.id },
      { stateDir: owner.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, metadata: { 'openai/threadId': owner.threadId }, signal: call.signal }),
      error => error.outcome.delivered === true && error.outcome.reason === 'settlement_failed' && error.outcome.retry === 'no')
      .then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    now += 299;
    t.mock.timers.tick(299);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    now++;
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, true, 'settlement releases the client with 100 ms of budget left');
    assert.equal(call.signal.aborted, false);
    await reply;
  } finally {
    call.dispose(); t.mock.timers.reset(); clock.mock.restore();
    release(); await held;
  }
  for (let i = 0; i < 100 && lookupMessage(owner, draft).prior.status !== 'submitted'; i++) await delay(20);
  assert.equal(lookupMessage(owner, draft).prior.status, 'submitted', 'disk repair continued after the reply');
});

const execFileAsync = promisify(execFile);

test('R2-C4-P1#3: ledger-worker tolerates transient stamp() errors on load and post-commit save, and call-store large() uses lstatSync with sharing-error fallback', async t => {
  // 1. Direct Worker harness verifying ledger-worker.mjs load (lines 16, 20) and post-commit save (line 34).
  const { owner, session, draft } = await setup(t);
  recordMessage(session, draft);
  const ledgerWorkerUrl = new URL('../lib/ledger-worker.mjs', import.meta.url).href;
  const ctrlBuf = new SharedArrayBuffer(12);
  const ctrl = new Int32Array(ctrlBuf);
  Atomics.store(ctrl, 0, 1); // 1=load-first, 2=load-second, 3=save-post
  const evalCode = `
    const fs = require('node:fs');
    const { syncBuiltinESMExports } = require('node:module');
    const { workerData } = require('node:worker_threads');
    const ctrl = new Int32Array(workerData.ctrlBuf);
    const origLstat = fs.lstatSync;
    const origRename = fs.renameSync;
    fs.renameSync = function(src, dst) {
      const res = origRename.call(this, src, dst);
      if (dst === workerData.stateFile) Atomics.store(ctrl, 2, 1);
      return res;
    };
    fs.lstatSync = function(target, opts) {
      if (target === workerData.stateFile) {
        const mode = Atomics.load(ctrl, 0);
        const hit = Atomics.add(ctrl, 1, 1) + 1;
        if (mode === 1 && hit === 1) {
          throw Object.assign(new Error('transient pre-load stamp error'), { code: 'EBUSY' });
        }
        if (mode === 2 && hit === 4) {
          throw Object.assign(new Error('transient post-load stamp error'), { code: 'EBUSY' });
        }
        if (mode === 3 && Atomics.exchange(ctrl, 2, 0) === 1) {
          throw Object.assign(new Error('transient post-commit stamp error'), { code: 'EBUSY' });
        }
      }
      return origLstat.call(this, target, opts);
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
  // (a) Pre-read stamp(file) throws EBUSY -> load falls back to store.readSession and succeeds.
  Atomics.store(ctrl, 1, 0);
  w.postMessage({ id: 1, method: 'lookup', args: [owner, draft], until });
  const r1 = await nextMessage();
  assert.equal(r1.error, undefined, `load-first must succeed: ${r1.error?.message}`);
  assert.equal(r1.value.prior.status, 'sending');

  // (b) Post-read stamp(file) throws EBUSY -> load skips caching and still returns validated session.
  Atomics.store(ctrl, 0, 2);
  Atomics.store(ctrl, 1, 0);
  w.postMessage({ id: 2, method: 'lookup', args: [owner, draft], until });
  const r2 = await nextMessage();
  assert.equal(r2.error, undefined, `load-second must succeed: ${r2.error?.message}`);
  assert.equal(r2.value.prior.status, 'sending');

  // (c) Post-commit stamp(file) after saveJson throws EBUSY -> save MUST NOT fail an already-committed write!
  Atomics.store(ctrl, 0, 3);
  Atomics.store(ctrl, 1, 0);
  Atomics.store(ctrl, 2, 0);
  w.postMessage({ id: 3, method: 'finish', args: [session, draft.id, { status: 'submitted', route: draft.route }], until });
  const r3 = await nextMessage();
  assert.equal(r3.error, undefined, `post-commit stamp error must not fail save: ${r3.error?.message}`);
  assert.equal(r3.value.status, 'submitted');
  assert.equal(lookupMessage(owner, draft).prior.status, 'submitted');

  // 2. call-store.mjs large() uses fs.lstatSync, returns false on Windows sharing errors, and never follows symlinks.
  const origLstat = fs.lstatSync;
  if (process.platform === 'win32') {
    let callsCount = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === session.stateFile && ++callsCount === 1) {
        throw Object.assign(new Error('transient sharing violation in large()'), { code: 'EBUSY' });
      }
      return origLstat(target, opts);
    });
    const lookedUp = await calls.lookupMessage(owner, draft);
    assert.equal(callsCount >= 2, true);
    assert.equal(lookedUp.prior.status, 'submitted');
    fs.lstatSync.mock.restore();
  }
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (target === session.stateFile) {
      const s = origLstat(target, opts);
      return Object.assign(Object.create(Object.getPrototypeOf(s)), s, {
        size: 1024 * 1024,
        isFile: () => false,
        isSymbolicLink: () => true,
      });
    }
    return origLstat(target, opts);
  });
  await assert.rejects(Promise.resolve().then(() => calls.lookupMessage(owner, draft)), { reason: 'state_unavailable' });
});

test('R2-C4-P1#4: offThread handles worker exit across await warmLedgerWorker() without TypeError and cleans up jobs if ref() throws', async t => {
  const { owner, session, draft } = await setup(t);
  recordMessage(session, draft);
  updateSession(session, state => { state.legacyPadding = 'x'.repeat(600_000); });
  const callStoreUrl = new URL('../lib/call-store.mjs', import.meta.url).href;

  // 1. Worker exits in microtask between startup resolve and offThread resumption -> rejects with state_unavailable (not TypeError).
  const exitRaceScript = `
    import assert from 'node:assert/strict';
    import { Worker } from 'node:worker_threads';
    const [ownerJson, draftJson] = process.argv.slice(1);
    const owner = JSON.parse(ownerJson), draft = JSON.parse(draftJson);
    let captured;
    const origOn = Worker.prototype.on;
    Worker.prototype.on = function(...args) {
      if (!captured) captured = this;
      return origOn.apply(this, args);
    };
    const calls = await import(${JSON.stringify(callStoreUrl)});
    const warm = calls.warmLedgerWorker();
    warm.then(() => { captured.emit('exit', 1); captured.terminate().catch(() => {}); });
    await assert.rejects(
      calls.lookupMessage(owner, draft),
      err => !(err instanceof TypeError) && err.reason === 'state_unavailable',
    );
  `;
  const r1 = await execFileAsync(process.execPath, ['--input-type=module', '-e', exitRaceScript, JSON.stringify(owner), JSON.stringify(draft)], {
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(r1.stderr, '');

  // 2. Worker.prototype.ref() throwing once cleans up jobs Map so subsequent work completes and worker unrefs cleanly.
  const refThrowScript = `
    import assert from 'node:assert/strict';
    import { Worker } from 'node:worker_threads';
    const [ownerJson, draftJson] = process.argv.slice(1);
    const owner = JSON.parse(ownerJson), draft = JSON.parse(draftJson);
    const origRef = Worker.prototype.ref;
    const origUnref = Worker.prototype.unref;
    let refCalls = 0, unrefCalls = 0;
    Worker.prototype.ref = function(...args) {
      if (++refCalls === 1) throw new Error('injected ref failure');
      return origRef.apply(this, args);
    };
    Worker.prototype.unref = function(...args) {
      unrefCalls++;
      return origUnref.apply(this, args);
    };
    const calls = await import(${JSON.stringify(callStoreUrl)});
    await assert.rejects(calls.lookupMessage(owner, draft), /injected ref failure/);
    const unrefsAfterFailure = unrefCalls;
    assert.ok(unrefsAfterFailure >= 1, 'jobs Map must be empty and worker unref called after ref() throw');
    const res = await calls.lookupMessage(owner, draft);
    assert.equal(res.prior.status, 'sending');
    assert.ok(unrefCalls > unrefsAfterFailure, 'worker must unref cleanly when jobs drain to zero');
  `;
  const r2 = await execFileAsync(process.execPath, ['--input-type=module', '-e', refThrowScript, JSON.stringify(owner), JSON.stringify(draft)], {
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(r2.stderr, '');
});

test('R2-C4-P2#5: finishMessage passes { settle: true } so cold-start ownStart warmup never busts the 1000ms settlement budget', {
  skip: process.platform !== 'win32',
  timeout: 20_000,
}, async t => {
  const { owner, session, draft } = await setup(t);
  recordMessage(session, draft);
  const slowHelper = path.join(owner.root, 'slow-ps-settle.mjs');
  fs.writeFileSync(slowHelper, `
    import { createInterface } from 'node:readline';
    setTimeout(() => {
      process.stdout.write('R\\n');
      createInterface({ input: process.stdin }).on('line', () => {
        process.stdout.write('S:133700000000000042\\n');
      });
    }, 1800);
  `);
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { performance } from 'node:perf_hooks';
    const [sessionJson, draftJson, helperFile] = process.argv.slice(1);
    const session = JSON.parse(sessionJson), draft = JSON.parse(draftJson);
    const origSpawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
        return origSpawn(process.execPath, [helperFile], options);
      }
      return origSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const calls = await import(${JSON.stringify(new URL('../lib/call-store.mjs', import.meta.url).href)});
    const { startCall, waitForSettlement } = await import(${JSON.stringify(new URL('../lib/call-time.mjs', import.meta.url).href)});
    const { stopProcessProbe } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
    const call = startCall({ deadlineMs: 10_000 });
    try {
      const started = performance.now();
      const finished = await waitForSettlement(
        calls.finishMessage(session, draft.id, { status: 'submitted', route: draft.route }),
        call.signal,
      );
      const elapsed = performance.now() - started;
      assert.equal(finished.status, 'submitted');
      assert.ok(elapsed < 700, 'cold finishMessage must cap warmup wait via { settle: true }, took ' + Math.round(elapsed) + 'ms');
    } finally {
      call.dispose();
      stopProcessProbe();
    }
  `;
  const res = await execFileAsync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(session), JSON.stringify(draft), slowHelper], {
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(res.stderr, '');
  assert.equal(lookupMessage(owner, draft).prior.status, 'submitted');
});

test('R4-P2#3: repairSettlement preserves interruptedSend projection when retiring a stale deferred receipt against a crashed retry', async t => {
  // Path 1 (line 173): lookup already sees crashed Attempt 2 (attemptId !== pending.record.attemptId).
  {
    const { owner, session, draft } = await setup(t);
    const { message: attempt1 } = await calls.recordMessage(session, draft);
    const terminal = { status: 'failed', route: draft.route, reason: 'target_unavailable' };
    await calls.finishMessage(session, draft.id, { ...terminal, attemptId: attempt1.attemptId });
    const { message: attempt2 } = await calls.recordMessage(session, { ...draft, retryFailed: true });
    assert.notEqual(attempt2.attemptId, attempt1.attemptId);
    // Simulate Attempt 2 crashing (dead PID + expired monotonic tick).
    updateSession(session, state => {
      const rec = Object.values(state.messages).find(r => r.id === draft.id);
      rec.senderPid = 2_147_483_647;
      rec.startedTick -= 61_000;
    });
    // Retain a stale deferred receipt for Attempt 1.
    calls.retainSettlement(session, attempt1, terminal);
    const looked = lookupMessage(owner, draft).prior;
    assert.equal(looked.attemptId, attempt2.attemptId);
    assert.equal(looked.status, 'uncertain');
    assert.equal(looked.interrupted, true);

    const retired = await calls.repairSettlement(session, looked);
    assert.equal(retired.attemptId, attempt2.attemptId);
    assert.equal(retired.status, 'uncertain');
    assert.equal(retired.interrupted, true);
    assert.equal(retired.retryable, false);
  }

  // Path 2 (line 186): caller holds stale prior for Attempt 1, enters repair(), finishMessage fails because Attempt 2 took over and crashed.
  {
    const { session, draft } = await setup(t);
    const { message: attempt1 } = await calls.recordMessage(session, draft);
    const stalePrior = { ...attempt1, interrupted: false, retryable: false };
    const terminal = { status: 'failed', route: draft.route, reason: 'target_unavailable' };
    await calls.finishMessage(session, draft.id, { ...terminal, attemptId: attempt1.attemptId });
    const { message: attempt2 } = await calls.recordMessage(session, { ...draft, retryFailed: true });
    assert.notEqual(attempt2.attemptId, attempt1.attemptId);
    updateSession(session, state => {
      const rec = Object.values(state.messages).find(r => r.id === draft.id);
      rec.senderPid = 2_147_483_647;
      rec.startedTick -= 61_000;
    });
    // Retain stale deferred receipt for Attempt 1 and pass stalePrior (same attemptId) to enter repair() fallback.
    calls.retainSettlement(session, attempt1, terminal);
    const retired = await calls.repairSettlement(session, stalePrior);
    assert.equal(retired.attemptId, attempt2.attemptId);
    assert.equal(retired.status, 'uncertain');
    assert.equal(retired.interrupted, true);
    assert.equal(retired.retryable, false);
  }
});

test('R5-P2#3: interruptedSend transitions unfingerprinted future-dated legacy sending records to uncertain instead of sticking as sending', async t => {
  const { owner, session, draft } = await setup(t);
  const futureAt = Date.now() + 3_600_000;

  // Direct check: missing, empty, or malformed fingerprint with a live PID and future createdAt must fall through to age < 0 -> true.
  for (const fingerprint of [undefined, null, '', 'short', 'Z'.repeat(64)]) {
    const legacy = {
      id: `legacy-${String(fingerprint)}`,
      direction: 'to_claude',
      message: 'legacy',
      status: 'sending',
      senderPid: process.pid,
      createdAt: futureAt,
      ...(fingerprint !== undefined ? { fingerprint } : {}),
    };
    assert.equal(interruptedSend(legacy), true, `unfingerprinted legacy record (${String(fingerprint)}) must be interrupted`);
  }

  // End-to-end ledger check: an unfingerprinted future-dated legacy 'sending' record in state.json reads and reconciles as 'uncertain'.
  recordMessage(session, draft);
  updateSession(session, state => {
    const rec = Object.values(state.messages).find(r => r.id === draft.id);
    delete rec.startedTick;
    delete rec.fingerprint;
    rec.senderPid = process.pid;
    rec.createdAt = futureAt;
    rec.status = 'sending';
  });
  assert.equal(lookupMessage(owner, draft).prior.status, 'uncertain');
  assert.equal(lookupMessage(owner, draft).prior.interrupted, true);
  assert.equal(getMessages(session, 10)[0].status, 'uncertain');
  const reconciled = recordMessage(session, draft);
  assert.equal(reconciled.created, false);
  assert.equal(reconciled.message.status, 'uncertain');

  // Contrast: a valid 64-hex fingerprinted future-dated legacy record still receives the 60s monotonic grace (R3D03).
  let mono = 1000;
  t.mock.method(performance, 'now', () => mono);
  const fingerprinted = {
    id: 'legacy-fp',
    direction: 'to_claude',
    message: 'legacy',
    status: 'sending',
    senderPid: process.pid,
    createdAt: futureAt,
    fingerprint: 'a'.repeat(64),
  };
  assert.equal(interruptedSend(fingerprinted), false);
  mono += 60_001;
  assert.equal(interruptedSend(fingerprinted), true);
});

test('R7-1: non-existent stateDir canonicalizes existing ancestors before/after creation and pendingKey normalizes session.stateFile for repairSettlement', async t => {
  const root = await nativeFixture(t);

  // 1a. Symlink/junction ancestor canonicalizes identically BEFORE and AFTER directory creation.
  const realParent = path.join(root.root, 'real-parent');
  const aliasParent = path.join(root.root, 'alias-parent');
  fs.mkdirSync(realParent, { recursive: true });
  fs.symlinkSync(realParent, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
  const missingViaAlias = path.join(aliasParent, 'new-state');
  const expectedCanonical = path.join(fs.realpathSync.native(realParent), 'new-state');
  assert.equal(resolveStateDirectory(missingViaAlias), expectedCanonical);
  assert.equal(
    defaultStateDir({ homeDir: path.join(root.root, 'h'), env: { MULTI_AGENT_BRIDGE_STATE_DIR: missingViaAlias } }),
    expectedCanonical,
  );
  fs.mkdirSync(expectedCanonical, { recursive: true });
  assert.equal(resolveStateDirectory(missingViaAlias), expectedCanonical);

  if (process.platform === 'win32') {
    const flipDrive = p => (/^[A-Z]:/.test(p) ? p[0].toLowerCase() : p[0].toUpperCase()) + p.slice(1);
    const missingLowerDrive = flipDrive(path.join(realParent, 'win-cased-state'));
    const beforeCreate = resolveStateDirectory(missingLowerDrive);
    assert.equal(beforeCreate, path.join(fs.realpathSync.native(realParent), 'win-cased-state'));
    fs.mkdirSync(beforeCreate, { recursive: true });
    assert.equal(resolveStateDirectory(missingLowerDrive), beforeCreate);
  }

  // Symlink/file rejection remains intact: regular file ancestor or non-directory target still fails closed.
  const regularFile = path.join(root.root, 'not-a-dir');
  fs.writeFileSync(regularFile, 'x');
  assert.throws(() => resolveStateDirectory(regularFile), { reason: 'state_unavailable' });
  assert.throws(() => resolveStateDirectory(path.join(regularFile, 'child')), { reason: 'state_unavailable' });

  // 1b. retainSettlement with alias/non-canonical stateFile is found and repaired by repairSettlement with canonical session.
  const stateReal = path.join(realParent, 'repair-state');
  const stateAlias = path.join(aliasParent, 'repair-state');
  const owner = { root: root.root, cwd: root.cwd, stateDir: stateReal, threadId: randomUUID() };
  const canonicalSession = createSession(owner);
  const draft = {
    id: 'r7-1-repair-key',
    direction: 'to_claude',
    message: 'Deferred via alias path',
    route: { from: { kind: 'codex', id: owner.threadId }, to: { kind: 'claude', id: 'peer' } },
  };
  const { message } = await calls.recordMessage(canonicalSession, draft);
  const aliasStateFile = process.platform === 'win32'
    ? path.join(stateAlias, canonicalSession.key, 'state.json').toLowerCase()
    : path.join(stateAlias, canonicalSession.key, 'state.json');
  const aliasSession = { ...canonicalSession, dir: path.dirname(aliasStateFile), stateFile: aliasStateFile };
  assert.notEqual(aliasSession.stateFile, canonicalSession.stateFile);

  calls.retainSettlement(aliasSession, message, { status: 'submitted', route: draft.route, receipt: { ok: true } });
  const repaired = await calls.repairSettlement(canonicalSession, lookupMessage(owner, draft).prior);
  assert.equal(repaired.status, 'submitted');
  assert.equal(lookupMessage(owner, draft).prior.status, 'submitted');
});

test('R7-6: ensureStateDirectory verify() tags untagged inspectDirectory errors as state_unavailable', async t => {
  const root = await nativeFixture(t);
  const homeDir = path.join(root.root, 'r7-6-home');
  const legacyV1 = path.join(homeDir, '.local', 'share', 'claude-codex-bridge');
  fs.mkdirSync(legacyV1, { recursive: true });
  assert.equal(
    defaultStateDir({ homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: legacyV1 } }),
    fs.realpathSync.native(legacyV1),
  );
  // Replace pinned legacy directory with a regular file so inspectDirectory(root) throws untagged Error.
  fs.rmSync(legacyV1, { recursive: true, force: true });
  fs.writeFileSync(legacyV1, 'replaced-with-file');
  assert.throws(
    () => ensureStateDirectory(path.join(legacyV1, 'nested')),
    err => err.reason === 'state_unavailable' && /moved or changed/.test(err.message),
  );
});

test('R7-7: state-lock retries external lockDir ENOENT with symlink safety, avoids false verifiedLive, and avoids killing Windows helper on lock release', async t => {
  // 7a. External lockDir removal between ensureStateDirectory and publish(lock, owner) recreates and succeeds.
  {
    const root = await nativeFixture(t);
    const syncDir = path.join(root.root, 'r7-7-enoent-sync');
    const asyncDir = path.join(root.root, 'r7-7-enoent-async');
    const origWrite = fs.writeFileSync;
    let removedSync = false;
    let removedAsync = false;
    t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (!removedSync && typeof target === 'string' && path.dirname(target) === syncDir && target.endsWith('.tmp')) {
        removedSync = true;
        fs.rmSync(syncDir, { recursive: true, force: true });
      }
      if (!removedAsync && typeof target === 'string' && path.dirname(target) === asyncDir && target.endsWith('.tmp')) {
        removedAsync = true;
        fs.rmSync(asyncDir, { recursive: true, force: true });
      }
      return origWrite(target, ...args);
    });
    assert.equal(withStateLock(syncDir, () => 'sync-ok'), 'sync-ok');
    assert.equal(removedSync, true);
    assert.equal(await withStateLockAsync(asyncDir, async () => 'async-ok'), 'async-ok');
    assert.equal(removedAsync, true);
    fs.writeFileSync.mock.restore();

    // Symlink replacement during ENOENT retry still fails closed with state_unavailable.
    const symlinkRetryDir = path.join(root.root, 'r7-7-enoent-link');
    const outsideTarget = path.join(root.root, 'r7-7-outside');
    fs.mkdirSync(outsideTarget, { recursive: true });
    let swappedToLink = false;
    t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (!swappedToLink && typeof target === 'string' && path.dirname(target) === symlinkRetryDir && target.endsWith('.tmp')) {
        swappedToLink = true;
        fs.rmSync(symlinkRetryDir, { recursive: true, force: true });
        fs.symlinkSync(outsideTarget, symlinkRetryDir, process.platform === 'win32' ? 'junction' : 'dir');
        throw Object.assign(new Error('removed externally'), { code: 'ENOENT' });
      }
      return origWrite(target, ...args);
    });
    await assert.rejects(
      withStateLockAsync(symlinkRetryDir, () => assert.fail('must not enter symlink lock dir')),
      { reason: 'state_unavailable' },
    );
    assert.equal(swappedToLink, true);
    assert.deepEqual(fs.readdirSync(outsideTarget), []);
    fs.writeFileSync.mock.restore();
  }

  // 7b. Inconclusive null probe or transient read error in probeWhileHeld must NOT populate verifiedLive.
  if (['win32', 'darwin'].includes(process.platform)) {
    const root = await nativeFixture(t);
    const lockDir = path.join(root.root, 'r7-7-no-false-verified-live');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'state.lock');
    const startField = process.platform === 'win32'
      ? { procStartFt: '133700000000000100' }
      : { procStartUtc: '2026-10-15T07:08:09.000Z' };
    const staleToken = process.platform === 'win32'
      ? '133700000000000999'
      : '2026-10-16T07:08:09.000Z';
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, token: 'foreign-stale', createdAt: Date.now(), ...startField }));

    let probeCalls = 0;
    const clock = 1000;
    // First probe returns null (inconclusive); second probe returns mismatched staleToken.
    // Because virtual clock never advances past FOREIGN_PROBE_INTERVAL_MS (500ms), a false
    // verifiedLive cache on the null probe would block the second probe forever until timeout!
    const result = await withStateLockAsync(lockDir, () => 'recovered-immediately', {
      waitMs: 500,
      now: () => clock,
      probe: pid => {
        if (pid !== process.ppid) return null;
        probeCalls++;
        return probeCalls === 1 ? null : staleToken;
      },
    });
    assert.equal(result, 'recovered-immediately');
    assert.ok(probeCalls >= 2, `expected immediate re-probe after null result without 500ms verifiedLive delay, got ${probeCalls}`);
  }

  // 7c. On Windows, normal lock release during probeWhileHeld acquires promptly without killing singleton WindowsProcessHelper.
  if (process.platform === 'win32') {
    const root = await nativeFixture(t);
    const lockDir = path.join(root.root, 'r7-7-no-helper-kill');
    fs.mkdirSync(lockDir, { recursive: true });
    const helperFile = path.join(root.root, 'slow-query-helper.mjs');
    fs.writeFileSync(helperFile, `
      import { createInterface } from 'node:readline';
      process.stdout.write('R\\n');
      createInterface({ input: process.stdin }).on('line', () => {
        setTimeout(() => { process.stdout.write('S:133700000000000100\\n'); }, 120);
      });
    `);
    const script = `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const [lockDir, helperFile] = process.argv.slice(1);
      const origSpawn = childProcess.spawn;
      let helperSpawns = 0;
      let helperKills = 0;
      childProcess.spawn = (command, args, options) => {
        if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
          helperSpawns++;
          const child = origSpawn(process.execPath, [helperFile], options);
          const origKill = child.kill.bind(child);
          child.kill = (...kargs) => { helperKills++; return origKill(...kargs); };
          return child;
        }
        return origSpawn(command, args, options);
      };
      syncBuiltinESMExports();
      const { withStateLockAsync } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
      const { stopProcessProbe } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
      try {
        // Warm ownStart once so helper is running.
        await withStateLockAsync(lockDir, async () => {});
        assert.equal(helperSpawns, 1);
        assert.equal(helperKills, 0);

        const lockFile = path.join(lockDir, 'state.lock');
        fs.writeFileSync(lockFile, JSON.stringify({
          pid: process.ppid,
          token: 'foreign-releasing',
          createdAt: Date.now(),
          procStartFt: '133700000000000100',
        }));
        // Release the lock after probeWhileHeld has started its 120ms WindowsProcessHelper query.
        const releaseTimer = setTimeout(() => { try { fs.unlinkSync(lockFile); } catch {} }, 45);
        try {
          const got = await withStateLockAsync(lockDir, async () => 'acquired-cleanly');
          assert.equal(got, 'acquired-cleanly');
        } finally { clearTimeout(releaseTimer); }

        assert.equal(helperSpawns, 1, 'singleton PowerShell helper must not be respawned');
        assert.equal(helperKills, 0, 'normal lock release during probeWhileHeld must NOT kill WindowsProcessHelper');
      } finally {
        stopProcessProbe();
      }
    `;
    const res = await execFileAsync(process.execPath, ['--input-type=module', '-e', script, lockDir, helperFile], {
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(res.stderr, '');
  }

  // 7d. R8 [C7 P1-1]: probeWhileHeld aborts its non-killing probe controller immediately on lock release
  //     (clearing inquire's timer and splicing queued jobs without killing WindowsProcessHelper),
  //     keeping 1:1 stdio framing aligned on the same helper PID for both in-flight and queued aborts!
  if (process.platform === 'win32') {
    const root = await nativeFixture(t);
    const lockDir = path.join(root.root, 'r8-c7-probe-while-held-framing');
    fs.mkdirSync(lockDir, { recursive: true });
    const helperFile = path.join(root.root, 'pid-echo-helper.mjs');
    fs.writeFileSync(helperFile, `
      import { createInterface } from 'node:readline';
      process.stdout.write('R\\n');
      createInterface({ input: process.stdin }).on('line', line => {
        const pid = Number(line.trim());
        const delayMs = pid === Number(process.argv[2]) ? 160 : (pid === 777777 ? 160 : 5);
        setTimeout(() => {
          process.stdout.write('S:1337000000' + String(pid).padStart(8, '0') + '\\n');
        }, delayMs);
      });
    `);
    const script = `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const [lockDir, helperFile] = process.argv.slice(1);
      const origSpawn = childProcess.spawn;
      let helperSpawns = 0;
      let helperKills = 0;
      let helperPid = null;
      const writtenPids = [];
      childProcess.spawn = (command, args, options) => {
        if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
          helperSpawns++;
          const child = origSpawn(process.execPath, [helperFile, String(process.ppid)], options);
          helperPid = child.pid;
          const origWrite = child.stdin.write.bind(child.stdin);
          child.stdin.write = (chunk, ...wargs) => {
            writtenPids.push(Number(String(chunk).trim()));
            return origWrite(chunk, ...wargs);
          };
          const origKill = child.kill.bind(child.kill);
          child.kill = (...kargs) => { helperKills++; return origKill(...kargs); };
          return child;
        }
        return origSpawn(command, args, options);
      };
      syncBuiltinESMExports();
      const { withStateLockAsync } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
      const { readProcessStart, stopProcessProbe } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
      try {
        const expectedFt = pid => '1337000000' + String(pid).padStart(8, '0');
        // Warm helper once.
        await withStateLockAsync(lockDir, async () => {});
        assert.equal(helperSpawns, 1);
        assert.equal(helperKills, 0);
        const firstHelperPid = helperPid;
        assert.ok(Number.isInteger(firstHelperPid) && firstHelperPid > 0);

        // Case A: In-flight probeWhileHeld query is aborted non-destructively when lock releases.
        const lockFile = path.join(lockDir, 'state.lock');
        fs.writeFileSync(lockFile, JSON.stringify({
          pid: process.ppid,
          token: 'foreign-inflight',
          createdAt: Date.now(),
          procStartFt: expectedFt(process.ppid),
        }));
        const releaseA = setTimeout(() => { try { fs.unlinkSync(lockFile); } catch {} }, 45);
        let followUpDuringAbandoned;
        try {
          const got = await withStateLockAsync(lockDir, async () => {
            // Immediately enqueue a probe for process.pid while the abandoned process.ppid reply is still in-flight!
            followUpDuringAbandoned = readProcessStart(process.pid, { platform: 'win32' });
            return 'acquired-inflight';
          });
          assert.equal(got, 'acquired-inflight');
        } finally { clearTimeout(releaseA); }

        // Must receive process.pid's exact FILETIME (never the abandoned process.ppid FILETIME!) on the same helper PID.
        assert.deepEqual(await followUpDuringAbandoned, { start: expectedFt(process.pid) });
        assert.equal(helperSpawns, 1);
        assert.equal(helperKills, 0);
        assert.equal(helperPid, firstHelperPid);

        // Case B: Queued probeWhileHeld query is spliced out immediately on lock release and never written to helper stdin!
        writtenPids.length = 0;
        const blocking = readProcessStart(777777, { platform: 'win32' });
        await new Promise(r => setTimeout(r, 15)); // Ensure 777777 is active on helper.
        fs.writeFileSync(lockFile, JSON.stringify({
          pid: process.ppid,
          token: 'foreign-queued',
          createdAt: Date.now(),
          procStartFt: expectedFt(process.ppid),
        }));
        const releaseB = setTimeout(() => { try { fs.unlinkSync(lockFile); } catch {} }, 45);
        try {
          const got = await withStateLockAsync(lockDir, async () => 'acquired-queued');
          assert.equal(got, 'acquired-queued');
        } finally { clearTimeout(releaseB); }
        assert.deepEqual(await blocking, { start: expectedFt(777777) });
        assert.deepEqual(await readProcessStart(process.pid, { platform: 'win32' }), { start: expectedFt(process.pid) });
        assert.equal(writtenPids.includes(process.ppid), false, 'spliced queued probeWhileHeld PID must never be written to stdin');
        assert.equal(helperSpawns, 1);
        assert.equal(helperKills, 0);
        assert.equal(helperPid, firstHelperPid);
      } finally {
        stopProcessProbe();
      }
    `;
    const res = await execFileAsync(process.execPath, ['--input-type=module', '-e', script, lockDir, helperFile], {
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(res.stderr, '');
  }
});
