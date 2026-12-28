import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { getBridgeConversation } from '../lib/bridge-history.mjs';
import { listMessages, lookupMessage, repairSettlement, retainSettlement, routedRecord, saveJson } from '../lib/call-store.mjs';
import { defaultStateDir, ensureStateDirectory, legacyStatePaths } from '../lib/state-directory.mjs';
import { replaceTextSync } from '../lib/state-files.mjs';
import { allocateOrder, createSession, finishMessage, getSession, readSession, recordMessage, withStateLock, withStateLockAsync } from '../lib/store.mjs';
import { nativeFixture } from './native-helpers.mjs';

const lock = (_, run) => run();
async function setup(t) {
  const owner = { ...await nativeFixture(t), threadId: randomUUID() };
  const session = createSession(owner, { lock(s, run) {
    fs.mkdirSync(s.dir, { recursive: true });
    return run();
  } });
  const route = { from: { kind: 'codex', id: owner.threadId }, to: { kind: 'claude', id: randomUUID() } };
  const add = id => recordMessage(session, { id, route, direction: 'to_claude', message: 'body-' + id }, { lock, order: 1 });
  const page = cursor => getBridgeConversation({ stateDir: owner.stateDir, ownerThreadId: owner.threadId, sessionId: route.to.id, limit: 1, cursor });
  return { owner, session, add, page };
}

test('a ledger or order clock that vanishes after observation cannot become fresh state', async t => {
  const { owner, session } = await setup(t);
  const clock = path.join(owner.stateDir, 'order', 'clock.json');
  fs.mkdirSync(path.dirname(clock));
  fs.writeFileSync(clock, '9000000000000000');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === clock || file === session.stateFile) throw Object.assign(new Error(), { code: 'ENOENT' });
    return open(file, ...args);
  });
  let now = 0;
  t.mock.method(performance, 'now', () => now += 2000);
  const outcome = fn => { try { fn(); } catch (error) { return error.reason; } };
  assert.deepEqual([outcome(() => getSession(owner)), outcome(() => allocateOrder(session, { lock }))],
    ['state_unavailable', 'state_unavailable']);
  fs.openSync.mock.restore();
  assert.equal(fs.readFileSync(clock, 'utf8'), '9000000000000000');
});

test('a ledger lost after the size probe fails closed in inline and worker lookups', async t => {
  const { owner, session, add } = await setup(t);
  const { message } = add('saved');
  finishMessage(session, message.id, { status: 'submitted', route: message.route }, { lock });
  const valid = fs.readFileSync(session.stateFile, 'utf8');
  const sender = { stateDir: owner.stateDir, threadId: owner.threadId };
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const result = stat(file, ...args);
    if (file === session.stateFile) fs.unlinkSync(file);
    return result;
  });
  const results = [];
  for (const padding of ['', ' '.repeat(512 * 1024)]) {
    for (const read of [() => lookupMessage(sender, message), () => routedRecord(sender, message.route, message.id)]) {
      fs.writeFileSync(session.stateFile, valid + padding);
      try { await read(); results.push('accepted'); } catch (error) { results.push(error.reason); }
    }
  }
  assert.deepEqual(results, Array(4).fill('state_unavailable'));
  assert.deepEqual(await lookupMessage(sender, message), { session: null, prior: null });
  assert.equal(await routedRecord(sender, message.route, message.id), null);
});

test('both writers preserve the readable ledger when the next snapshot would exceed its byte limit', async t => {
  const { session, add } = await setup(t);
  const before = fs.readFileSync(session.stateFile);
  const state = readSession(session);
  const byteLength = Buffer.byteLength;
  // Model the serialized UTF-8 length without allocating a 32 MiB fixture.
  t.mock.method(Buffer, 'byteLength', (value, ...args) => typeof value === 'string' && value.includes('"messages"')
    ? 32 * 1024 * 1024 + 1 : byteLength(value, ...args));
  assert.throws(() => add('oversize'), { reason: 'state_unavailable' });
  await assert.rejects(saveJson(session.stateFile, state), { reason: 'state_unavailable' });
  assert.deepEqual(fs.readFileSync(session.stateFile), before);
});

test('malformed UTF-8 never becomes replacement text in a receipt or a history page', async t => {
  const { session, add, page } = await setup(t);
  add('invalid');
  const bytes = fs.readFileSync(session.stateFile);
  bytes[bytes.indexOf('body-invalid')] = 0xff;
  fs.writeFileSync(session.stateFile, bytes);
  const result = await page();
  assert.deepEqual([result.incomplete, result.messages.length], [true, 0]);
  assert.throws(() => readSession(session), { reason: 'state_unavailable' });
});

test('duplicate decoded keys cannot hide a submitted receipt in inline or worker reads', async t => {
  const { owner, session, add, page } = await setup(t);
  const { message } = add('saved');
  finishMessage(session, message.id, { status: 'submitted', route: message.route }, { lock });
  const state = readSession(session);
  const [key] = Object.keys(state.messages);
  const valid = JSON.stringify({ ...state, notes: [{ x: '":{\\}' }, { x: 2 }] });
  const lookup = async () => lookupMessage({ stateDir: owner.stateDir, threadId: owner.threadId }, message);
  for (const padding of ['', ' '.repeat(512 * 1024)]) {
    for (const text of [
      valid.slice(0, -1) + ',"messages":{}}',
      valid.slice(0, -1) + ',"m\\u0065ssages" : {}}',
      valid.replace('"messages":{', '"messages":{' + JSON.stringify(key) + ':{},'),
      valid.replace('"status":"submitted"', '"status":"submitted","st\\u0061tus":"failed"'),
    ]) {
      fs.writeFileSync(session.stateFile, text + padding);
      await assert.rejects(lookup(), { reason: 'state_unavailable' });
      assert.throws(() => recordMessage(session, message, { peek: false, lock, order: 2 }), { reason: 'state_unavailable' });
      assert.equal((await page()).incomplete, true);
      assert.ok(fs.readFileSync(session.stateFile, 'utf8') === text + padding);
    }
    fs.writeFileSync(session.stateFile, valid + padding);
    assert.equal((await lookup()).prior.status, 'submitted');
  }
});

test('a malformed local route cannot hide a receipt behind a new host field or advance its cursor', async t => {
  const { session, add, page } = await setup(t);
  add('a'); add('b');
  const first = await page();
  assert.ok(first.next_cursor);
  const state = readSession(session);
  const earlier = Object.values(state.messages).find(record => record.id !== first.messages[0].id);
  earlier.route.from.host_id = 'ssh:remote';
  fs.writeFileSync(session.stateFile, JSON.stringify(state));
  const damaged = await page(first.next_cursor);
  assert.equal(damaged.incomplete, true);
  assert.equal(damaged.next_cursor, first.next_cursor);
  assert.deepEqual(damaged.messages, []);
});

test('a waiter polls a held lock without repeatedly creating and deleting publication files', async t => {
  const { root } = await nativeFixture(t);
  const file = path.join(root, 'state.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'held' }));
  const link = fs.linkSync, open = fs.openSync;
  let publications = 0, reads = 0;
  t.mock.method(fs, 'linkSync', (source, target) => {
    if (target === file) publications++;
    return link(source, target);
  });
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file && ++reads === 4) fs.unlinkSync(file);
    return open(target, ...args);
  });
  assert.equal(withStateLock(root, () => 'done', { probe: () => null }), 'done');
  assert.ok(publications <= 2);
  assert.equal(fs.existsSync(file), false);
});

test('a pinned legacy root cannot be redirected through a new junction between calls', async t => {
  const { root } = await nativeFixture(t);
  const [legacy] = legacyStatePaths(root);
  const alternate = path.join(root, 'alternate');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(alternate);
  const select = () => defaultStateDir({ homeDir: root, env: { MULTI_AGENT_BRIDGE_STATE_DIR: legacy } });
  const selected = select();
  fs.renameSync(legacy, path.join(root, 'original'));
  fs.symlinkSync(alternate, legacy, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => ensureStateDirectory(path.join(selected, 'sender')), { reason: 'state_unavailable' });
  assert.throws(select, { reason: 'state_unavailable' });
  assert.deepEqual(fs.readdirSync(alternate), []);
});

test('a warm worker cannot follow a replaced session directory to an unchanged ledger', async t => {
  const { owner, session, add } = await setup(t);
  add('warm');
  fs.appendFileSync(session.stateFile, ' '.repeat(512 * 1024));
  assert.equal((await listMessages(session, 1)).rows.length, 1);
  const moved = path.join(owner.root, 'moved');
  fs.renameSync(session.dir, moved);
  fs.symlinkSync(moved, session.dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(async () => listMessages(session, 1), { reason: 'state_unavailable' });
});

test('a stale lookup cannot discard the retained outcome of a newer attempt', async t => {
  const { session, add } = await setup(t);
  const current = add('pending').message;
  const stale = { ...current, attemptId: randomUUID(), status: 'failed' };
  retainSettlement(session, current, { route: current.route, status: 'submitted' });
  const saved = readSession(session);
  fs.unlinkSync(session.stateFile);
  try {
    await assert.rejects(repairSettlement(session, stale), { reason: 'prior_uncertain' });
  } finally {
    const restored = Object.values(saved.messages)[0];
    restored.status = 'submitted';
    fs.writeFileSync(session.stateFile, JSON.stringify(saved));
    await repairSettlement(session, restored);
  }
});

test('R9 C7-P1-4: ledger-worker preserves warm cache across pre-load deadline/cancel, invalid_argument, id_conflict, and read-only errors, while invalidating on mutating/storage/state_unavailable errors', async t => {
  const { owner, session, add } = await setup(t);
  const { message } = add('cached-msg');
  const ledgerWorkerUrl = new URL('../lib/ledger-worker.mjs', import.meta.url).href;
  // ctrl[0]: openSync counter for session.stateFile; ctrl[1]: storage error injection mode (1 = throw EACCES on lstatSync).
  const ctrlBuf = new SharedArrayBuffer(8);
  const ctrl = new Int32Array(ctrlBuf);
  const evalCode = `
    const fs = require('node:fs');
    const { syncBuiltinESMExports } = require('node:module');
    const { workerData } = require('node:worker_threads');
    const ctrl = new Int32Array(workerData.ctrlBuf);
    const origOpen = fs.openSync;
    const origLstat = fs.lstatSync;
    fs.openSync = function(target, ...rest) {
      if (target === workerData.stateFile) Atomics.add(ctrl, 0, 1);
      return origOpen.call(this, target, ...rest);
    };
    fs.lstatSync = function(target, ...rest) {
      if (target === workerData.stateFile && Atomics.load(ctrl, 1) === 1) {
        throw Object.assign(new Error('Simulated storage read failure'), { syscall: 'lstat', code: 'EACCES' });
      }
      return origLstat.call(this, target, ...rest);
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

  const future = () => Number(process.hrtime.bigint()) / 1e6 + 30_000;
  const sender = { stateDir: owner.stateDir, threadId: owner.threadId };
  const draft = { id: message.id, route: message.route, direction: 'to_claude', message: message.message };
  const conflictDraft = { ...draft, message: 'conflicting-body' };
  let seq = 0;
  const call = (method, args, { until = future(), stop } = {}) => {
    w.postMessage({ id: ++seq, method, args, until, stop });
    return nextMessage();
  };

  // 1. Warm the cache with one lookup -> opens file once.
  const warm = await call('lookup', [sender, draft]);
  assert.equal(warm.error, undefined);
  assert.equal(warm.value.prior.id, 'cached-msg');
  assert.equal(Atomics.load(ctrl, 0), 1);

  // 2. Verify cache hit on second lookup -> still 1 open.
  const hit = await call('lookup', [sender, draft]);
  assert.equal(hit.error, undefined);
  assert.equal(Atomics.load(ctrl, 0), 1);

  // 3. Pre-load deadline & cancel errors on record, finish, and lookup must NOT clear cache.
  const stopFlag = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(stopFlag, 0, 1);
  assert.equal((await call('record', [session, draft, 2], { until: 0 })).error.code, 'BRIDGE_DEADLINE');
  assert.equal((await call('finish', [session, message.id, { status: 'submitted', route: message.route }], { until: 0 })).error.code, 'BRIDGE_DEADLINE');
  assert.equal((await call('lookup', [sender, draft], { until: 0 })).error.code, 'BRIDGE_DEADLINE');
  assert.equal((await call('record', [session, draft, 2], { stop: stopFlag })).error.code, 'ABORT_ERR');
  assert.equal((await call('finish', [session, message.id, { status: 'submitted', route: message.route }], { stop: stopFlag })).error.code, 'ABORT_ERR');
  assert.equal((await call('list', [session, 5, undefined], { stop: stopFlag })).error.code, 'ABORT_ERR');

  // 4. Pre-load invalid_argument errors on record, finish, and list must NOT clear cache.
  assert.equal((await call('record', [session, { ...draft, message: '   ' }, 2])).error.reason, 'invalid_argument');
  assert.equal((await call('finish', [session, message.id, { status: 'bogus', route: message.route }])).error.reason, 'invalid_argument');
  assert.equal((await call('list', [session, -1, undefined])).error.reason, 'invalid_argument');

  // 5. id_conflict on lookup and record, plus read-only/unknown errors must NOT clear cache.
  assert.equal((await call('lookup', [sender, conflictDraft])).error.reason, 'id_conflict');
  assert.equal((await call('record', [session, conflictDraft, 2])).error.reason, 'id_conflict');
  assert.equal((await call('bogus_op', [])).error.reason, undefined);

  // Confirm cache remained warm across EVERY error in steps 3-5!
  const stillWarm = await call('lookup', [sender, draft]);
  assert.equal(stillWarm.error, undefined);
  assert.equal(stillWarm.value.prior.id, 'cached-msg');
  assert.equal(Atomics.load(ctrl, 0), 1, 'non-mutating/pre-load errors must never wipe the warm snapshot cache');

  // 6. Post-load mutating error on finish (wrong message ID) MUST clear cache.
  const finishErr = await call('finish', [session, 'unknown-id', { status: 'submitted', route: message.route }]);
  assert.ok(finishErr.error);
  const afterFinishErr = await call('lookup', [sender, draft]);
  assert.equal(afterFinishErr.error, undefined);
  assert.equal(Atomics.load(ctrl, 0), 2, 'post-load error during finish must invalidate cached snapshot');

  // 7. Post-load mutating error on record (prior_uncertain) MUST clear cache.
  const recordErr = await call('record', [session, { ...draft, id: 'missing-id', reconcileOnly: true }, undefined]);
  assert.equal(recordErr.error.reason, 'prior_uncertain');
  const afterRecordErr = await call('lookup', [sender, draft]);
  assert.equal(afterRecordErr.error, undefined);
  assert.equal(Atomics.load(ctrl, 0), 3, 'post-load error during record must invalidate cached snapshot');

  // 8. state_unavailable error (attemptId mismatch on finish) MUST clear cache.
  const mismatchErr = await call('finish', [session, message.id, { status: 'submitted', route: message.route, attemptId: 'wrong-attempt' }]);
  assert.equal(mismatchErr.error.reason, 'state_unavailable');
  const afterMismatch = await call('lookup', [sender, draft]);
  assert.equal(afterMismatch.error, undefined);
  assert.equal(Atomics.load(ctrl, 0), 4, 'state_unavailable error must invalidate cached snapshot');

  // 9. Storage error during read-only lookup MUST clear cache.
  Atomics.store(ctrl, 1, 1);
  const storageErr = await call('lookup', [sender, draft]);
  Atomics.store(ctrl, 1, 0);
  assert.equal(storageErr.error.reason, 'state_unavailable');
  const afterStorage = await call('lookup', [sender, draft]);
  assert.equal(afterStorage.error, undefined);
  assert.equal(Atomics.load(ctrl, 0), 5, 'storage error must invalidate cached snapshot');
});

test('R10 C7-P2-3: atomic temp writes pass flush: true in replaceTextSync, saveJson, and state-lock publish', async t => {
  const { owner, session } = await setup(t);
  const docFile = path.join(owner.root, 'atomic-doc.json');
  const syncLockDir = path.join(owner.root, 'sync-lock-flush');
  const asyncLockDir = path.join(owner.root, 'async-lock-flush');
  const origWrite = fs.writeFileSync;
  const writes = [];

  t.mock.method(fs, 'writeFileSync', (target, data, opts) => {
    if (typeof target === 'string' && target.endsWith('.tmp')) {
      writes.push({ target, opts });
    }
    return origWrite(target, data, opts);
  });

  // 1. lib/state-files.mjs replaceTextSync
  replaceTextSync(docFile, '{"ok":true}\n');
  // 2. lib/call-store.mjs saveJson
  await saveJson(session.stateFile, readSession(session));
  // 3. lib/state-lock.mjs publish (sync + async)
  assert.equal(withStateLock(syncLockDir, () => 'sync-ok'), 'sync-ok');
  assert.equal(await withStateLockAsync(asyncLockDir, async () => 'async-ok'), 'async-ok');

  fs.writeFileSync.mock.restore();

  const expectedOpts = { flag: 'wx', mode: 0o600, flush: true };
  const byPrefix = prefix => writes.filter(entry => entry.target.startsWith(`${prefix}.`));
  const docWrites = byPrefix(docFile);
  const stateWrites = byPrefix(session.stateFile);
  const syncLockWrites = byPrefix(path.join(syncLockDir, 'state.lock'));
  const asyncLockWrites = byPrefix(path.join(asyncLockDir, 'state.lock'));

  assert.equal(docWrites.length, 1);
  assert.equal(stateWrites.length, 1);
  assert.equal(syncLockWrites.length, 1);
  assert.equal(asyncLockWrites.length, 1);
  for (const entry of [...docWrites, ...stateWrites, ...syncLockWrites, ...asyncLockWrites]) {
    assert.deepEqual(entry.opts, expectedOpts, `expected flush: true atomic options for ${entry.target}`);
  }
  assert.equal(fs.readFileSync(docFile, 'utf8'), '{"ok":true}\n');
  assert.equal(fs.existsSync(path.join(syncLockDir, 'state.lock')), false);
  assert.equal(fs.existsSync(path.join(asyncLockDir, 'state.lock')), false);
});
