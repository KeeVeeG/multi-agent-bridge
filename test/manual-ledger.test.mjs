import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { getBridgeConversation } from '../lib/bridge-history.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { manualLedgerPaths, updateManualEntry, visitManualRecords } from '../lib/manual-ledger.mjs';
import { readManualCatalog, readManualPage, readManualRecords } from '../lib/manual-service.mjs';
import { createSession, recordMessage, finishMessage } from '../lib/store.mjs';
import { nativeFixture } from './native-helpers.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const escapedText = '\u0001'.repeat(65534) + 'é'; // 64 KiB of text, almost 384 KiB on disk.
const asJson = value => JSON.stringify(value, null, 2) + '\n';
const keyFor = row => hash(JSON.stringify([row.session_id, row.message_id]));

async function setup(t) {
  const { stateDir } = await nativeFixture(t);
  const threadId = 'manual-storage-fixture';
  const paths = manualLedgerPaths(stateDir, threadId, hash(threadId));
  const sessionId = randomUUID();
  const records = {};
  const ledger = { schemaVersion: 1, owner_thread_id: threadId, records };
  fs.mkdirSync(paths.directory, { recursive: true });
  function row(message_id, message = 'Original manual text', session_id = sessionId) {
    const route = { from: { kind: 'codex', id: threadId }, to: { kind: 'claude', id: session_id } };
    const fingerprint = hash(JSON.stringify({ direction: 'to_claude', message, route }));
    return { message_id, session_id, fingerprint, message, manual: true, send_status: 'submitted',
      notice_status: 'submitted', notice_attempted: true, sender_pid: process.pid, createdAt: 100, updatedAt: 101 };
  }
  return { paths, ledger, records, sessionId, row, read: options => readManualRecords({ stateDir, threadId, ...options }),
    conversation: options => getBridgeConversation({ stateDir, ownerThreadId: threadId, sessionId, ...options }),
    body: key => path.join(paths.directory, `body-${key}.json`),
    overflow: key => path.join(paths.directory, `overflow-${key}.json`) };
}

function replace(file, value, old = fs.statSync(file)) {
  const temp = `${file}.replacement`;
  fs.writeFileSync(temp, asJson(value));
  fs.utimesSync(temp, old.atime, old.mtime);
  fs.renameSync(temp, file);
}

test('warm manual pages never reopen unchanged unrelated legacy overflow bodies; external replacements invalidate only changed files', async t => {
  const f = await setup(t);
  const legacy = f.row('embedded-v1');
  f.records[keyFor(legacy)] = legacy;
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  const selected = f.row('detached-body', 'Unicode é🦊\nThe original manual-only text.');
  await updateManualEntry(f.paths, keyFor(selected), () => selected);
  const foreignPeer = randomUUID();
  let foreignFile, last;
  // Exceed the body cache's byte budget while keeping all overflow metadata small.
  for (let i = 0; i < 45; i++) {
    const record = f.row(`embedded-overflow-${i}`, escapedText, foreignPeer);
    foreignFile = f.overflow(keyFor(record));
    last = { schemaVersion: 1, owner_thread_id: f.paths.threadId, record };
    fs.writeFileSync(foreignFile, asJson(last));
  }
  const opens = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && path.dirname(file) === f.paths.directory && file.endsWith('.json')) opens.push(file);
    return open(file, ...args);
  });
  const catalog = f.read({ includeMessage: false });
  assert.equal(catalog.length, 47);
  assert.ok(catalog.every(record => !Object.hasOwn(record, 'message')));
  assert.equal(opens.filter(file => path.basename(file).startsWith('body-')).length, 0);
  const page = () => f.read({ sessionId: f.sessionId });
  assert.deepEqual(page().map(record => record.message), [legacy.message, selected.message]);
  opens.length = 0;
  assert.deepEqual(page().map(record => record.message), [legacy.message, selected.message]);
  assert.deepEqual(opens, []);

  last.record.notice_status = 'uncertain'; // Equal length and deliberately restore mtime on the replacement.
  const originalSize = fs.statSync(foreignFile).size;
  replace(foreignFile, last);
  assert.equal(fs.statSync(foreignFile).size, originalSize);
  assert.deepEqual(page().map(record => record.message), [legacy.message, selected.message]);
  assert.deepEqual(opens, [foreignFile]);
  assert.equal(f.read({ sessionId: foreignPeer, includeMessage: false }).find(record => record.message_id === last.record.message_id).notice_status, 'uncertain');

  // Outside writers can also edit state.json in place, with the same size.
  const ledger = JSON.parse(fs.readFileSync(f.paths.file));
  ledger.records[keyFor(legacy)].notice_status = 'uncertain';
  fs.writeFileSync(f.paths.file, asJson(ledger));
  opens.length = 0;
  assert.equal(page().find(record => record.message_id === legacy.message_id).notice_status, 'uncertain');
  assert.deepEqual(opens, [f.paths.file]);

  const body = f.body(keyFor(selected));
  const envelope = JSON.parse(fs.readFileSync(body));
  replace(body, { ...envelope, message: selected.message.replace('original', 'forged!!') });
  opens.length = 0;
  const missing = page().find(record => record.message_id === selected.message_id);
  assert.equal(missing.send_status, 'submitted');
  assert.equal(Object.hasOwn(missing, 'message'), false);
  assert.deepEqual(opens, [body]);
  const conversation = await f.conversation();
  assert.deepEqual(conversation.messages.map(record => record.message), [legacy.message]);
  assert.ok(conversation.warnings.some(warning => /without matching saved message text/.test(warning)));

  replace(body, envelope);
  assert.equal(page().find(record => record.message_id === selected.message_id).message, selected.message);
  assert.equal(f.read({ sessionId: foreignPeer, includeMessage: record => record.message_id === last.record.message_id })
    .find(record => record.message_id === last.record.message_id).message, escapedText);
  fs.rmSync(foreignFile);
  assert.equal(f.read({ includeMessage: false }).length, 46);
});

test('capacity migration leaves the prior ledger intact on a sidecar fault and preserves its claims after recovery', async t => {
  const f = await setup(t);
  for (let i = 0; i < 10; i++) {
    const record = f.row(`embedded-${i}`, escapedText);
    f.records[keyFor(record)] = record;
  }
  const cap = 4 * 1024 * 1024;
  f.ledger.padding = '';
  f.ledger.padding = 'x'.repeat(cap - 8 - Buffer.byteLength(asJson(f.ledger)));
  const before = asJson(f.ledger);
  fs.writeFileSync(f.paths.file, before);
  const next = f.row('new-compact-reservation');
  const nextKey = keyFor(next);
  const faultFile = f.body(Object.keys(f.records)[2]);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === faultFile) throw Object.assign(new Error('migration disk cut'), { code: 'ENOSPC' });
    return rename(source, destination);
  });
  await assert.rejects(updateManualEntry(f.paths, nextKey, () => next), { code: 'ENOSPC' });
  assert.ok(fs.existsSync(f.body(nextKey)));
  assert.equal(fs.readFileSync(f.paths.file, 'utf8'), before);
  assert.equal(f.read().length, 10);
  assert.ok(f.read().every(record => record.message === escapedText && record.notice_attempted));
  fs.renameSync.mock.restore();
  await updateManualEntry(f.paths, nextKey, () => next);
  const rows = JSON.parse(fs.readFileSync(f.paths.file)).records;
  assert.equal(Object.keys(rows).length, 11);
  assert.ok(Object.values(rows).every(record => record.notice_attempted && !Object.hasOwn(record, 'message')));
  assert.equal(f.read().find(record => record.message_id === next.message_id).message, next.message);
  assert.ok(f.read().filter(record => record.message_id.startsWith('embedded-')).every(record => record.message === escapedText));
});

test('a replacement during an open ledger read is rejected by the post-read path check', async t => {
  const f = await setup(t);
  const record = f.row('read-cut');
  f.records[keyFor(record)] = record;
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  const next = structuredClone(f.ledger);
  next.records[keyFor(record)].notice_status = 'uncertain';
  const temp = `${f.paths.file}.replacement`;
  fs.writeFileSync(temp, asJson(next));
  const read = fs.readSync, lstat = fs.lstatSync;
  let cut = false;
  t.mock.method(fs, 'readSync', (fd, ...args) => { cut = true; return read(fd, ...args); });
  // Windows can forbid the actual rename while fd is open. Present the replacement
  // identity precisely at the post-read lstat without altering what fd returns.
  t.mock.method(fs, 'lstatSync', (file, ...args) => lstat(cut && file === f.paths.file ? temp : file, ...args));
  assert.throws(() => f.read(), /changed while it was read/);
  assert.equal(cut, true);
  fs.lstatSync.mock.restore();
  fs.renameSync(temp, f.paths.file);
  assert.equal(f.read()[0].notice_status, 'uncertain');
});

test('a directory identity change prevents publishing even a warm manual snapshot', async t => {
  const f = await setup(t);
  const record = f.row('directory-cut');
  f.records[keyFor(record)] = record;
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  assert.equal(f.read()[0].message, record.message);
  const replacement = `${f.paths.directory}.replacement`;
  fs.mkdirSync(replacement);
  const lstat = fs.lstatSync;
  let sawLedger = false;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === f.paths.file) sawLedger = true;
    return lstat(sawLedger && file === f.paths.directory ? replacement : file, ...args);
  });
  assert.throws(() => f.read(), /directories changed during access/);
});

test('ST04: exact history does not synchronously stat each unrelated overflow on cold or warm reads', async t=>{
  const f=await setup(t), other=randomUUID();
  for(let i=0;i<48;i++) {const row=f.row('other-'+i,'Foreign',other);fs.writeFileSync(f.overflow(keyFor(row)),asJson({schemaVersion:1,owner_thread_id:f.paths.threadId,record:row}));}
  const selected=f.row('selected');f.records[keyFor(selected)]=selected;fs.writeFileSync(f.paths.file,asJson(f.ledger));
  const stat=fs.lstatSync;let probes=0;t.mock.method(fs,'lstatSync',(file,...args)=>{if(path.basename(String(file)).startsWith('overflow-'))probes++;return stat(file,...args)});
  for(let i=0;i<2;i++)assert.deepEqual((await f.conversation()).messages.map(r=>r.id),['selected']); assert.equal(probes,0);
  const fresh=f.row('new');fs.writeFileSync(f.overflow(keyFor(fresh)),asJson({schemaVersion:1,owner_thread_id:f.paths.threadId,record:fresh}));
  assert.deepEqual((await f.conversation()).messages.map(r=>r.id).sort(),['new','selected']);
});

test('ST02: a damaged detached manual body blocks only its interval; repair resumes at the same boundary', async t => {
  const f = await setup(t), foreign = randomUUID();
  for (const row of ['a', 'b', 'c', 'd'].map(id => f.row(id)).concat(f.row('other', 'Unrelated', foreign))) {
    await updateManualEntry(f.paths, keyFor(row), () => row);
  }
  const c = f.body(keyFor(f.row('c'))), other = f.body(keyFor(f.row('other', 'Unrelated', foreign)));
  const envelope = JSON.parse(fs.readFileSync(c));
  replace(c, { ...envelope, message: 'Invalid text' }); fs.unlinkSync(other);
  for (const historyOrder of [undefined, 'commit']) {
    const first = await f.conversation({ limit: 1, historyOrder });
    assert.deepEqual(first.messages.map(r => r.id), ['d']); assert.notEqual(first.incomplete, true);
    const gap = await f.conversation({ limit: 1, cursor: first.next_cursor });
    assert.deepEqual(gap.messages, []); assert.equal(gap.incomplete, true);
    assert.equal(gap.next_cursor, first.next_cursor); assert.equal(gap.has_more, true);
    replace(c, envelope);
    const repaired = await f.conversation({ cursor: gap.next_cursor });
    assert.deepEqual(repaired.messages.map(r => r.id), ['a', 'b', 'c']); assert.notEqual(repaired.incomplete, true);
    replace(c, { ...envelope, message: 'Invalid text' });
  }
});

test('a continuation waits for its unread manual row or the restored primary on the same route', async t => {
  const f = await setup(t);
  const session = createSession({ stateDir: f.paths.state, threadId: f.paths.threadId, cwd: f.paths.state });
  const route = { from: { kind: 'codex', id: f.paths.threadId }, to: { kind: 'claude', id: f.sessionId } };
  for (const id of ['a', 'b', 'c']) {
    recordMessage(session, { id, message: id, direction: 'to_claude', route, manual: true });
    finishMessage(session, id, { route, status: 'submitted' });
  }
  const primary = JSON.parse(fs.readFileSync(session.stateFile));
  const missing = { ...primary, messages: { ...primary.messages } };
  for (const [key, record] of Object.entries(primary.messages)) {
    record.createdAt = record.orderAt = { a: 1, b: 2, c: 3 }[record.id];
    if (record.id === 'b') delete missing.messages[key];
  }
  const shadow = { ...f.row('b', 'b'), createdAt: 2, orderAt: 2 };
  for (const historyOrder of [undefined, 'commit']) {
    fs.writeFileSync(session.stateFile, asJson(missing));
    f.records[keyFor(shadow)] = shadow;
    fs.writeFileSync(f.paths.file, asJson(f.ledger));
    const first = await f.conversation({ limit: 1, historyOrder });
    assert.deepEqual(first.messages.map(r => r.id), ['c']);
    fs.unlinkSync(f.paths.file);
    const cursor = first.next_cursor;
    const gap = await f.conversation({ cursor });
    assert.deepEqual([gap.messages, gap.incomplete, gap.has_more, gap.next_cursor], [[], true, true, cursor]);
    assert.ok(gap.warnings.length);
    fs.writeFileSync(session.stateFile, asJson(primary));
    assert.deepEqual((await f.conversation({ cursor })).messages.map(r => r.id), ['a', 'b']);
  }
});

test('commit pages ignore negative order clocks on primary and manual-only rows', async t => {
  const f = await setup(t);
  const session = createSession({ stateDir: f.paths.state, threadId: f.paths.threadId, cwd: f.paths.state });
  const route = { from: { kind: 'codex', id: f.paths.threadId }, to: { kind: 'claude', id: f.sessionId } };
  recordMessage(session, { id: 'primary', message: 'one', direction: 'to_claude', route }, { order: -1 });
  for (const [id, at] of [['oldest', 1], ['middle', 2]]) {
    const row = { ...f.row(id), createdAt: at, orderAt: -2 };
    f.records[keyFor(row)] = row;
  }
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  let cursor;
  for (const id of ['primary', 'middle', 'oldest']) {
    const page = await f.conversation({ limit: 1, historyOrder: 'commit', cursor });
    assert.deepEqual(page.messages.map(r => r.id), [id]);
    cursor = page.next_cursor;
  }
  assert.equal(cursor, null);
});

test('Windows detached body retries yield, respect cancellation and share one budget across a history page',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await setup(t), first = f.row('first'), file = f.body(keyFor(first));
    fs.writeFileSync(file, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, fingerprint: first.fingerprint, message: first.message }));
    const denied = new Set();
    for (let i = 0; i < 60; i++) {
      const { message, ...row } = i ? f.row('other-' + i) : first;
      f.records[keyFor(row)] = row;
      if (i) denied.add(f.body(keyFor(row)));
    }
    fs.writeFileSync(f.paths.file, asJson(f.ledger));
    const open = fs.openSync, stat = fs.lstatSync, cancel = new AbortController();
    let attempts = 0, later = 0, blocking = 0, transient = false;
    t.mock.method(Atomics, 'wait', () => { blocking++; throw new Error('Synchronous sharing wait'); });
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === file && (++attempts === 1 || !transient)) {
        if (!cancel.signal.aborted) queueMicrotask(() => cancel.abort());
        throw Object.assign(new Error('Busy'), { code: 'EACCES' });
      }
      return open(target, ...args);
    });
    t.mock.method(fs, 'lstatSync', (target, ...args) => {
      if (denied.has(target)) { later++; throw Object.assign(new Error('Busy'), { code: 'EPERM' }); }
      return stat(target, ...args);
    });
    const page = signal => readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId, signal });
    await assert.rejects(page(cancel.signal), { code: 'ABORT_ERR' });
    assert.deepEqual([attempts, later, blocking], [1, 0, 0]);
    attempts = 0;
    const gap = await f.conversation({ limit: 1 });
    assert.equal(gap.incomplete, true); assert.deepEqual(gap.messages, []);
    assert.ok(attempts > 1); assert.equal(later, denied.size);
    attempts = 0; transient = true; denied.clear();
    assert.equal((await page())[0].message, first.message);
    assert.deepEqual([attempts, blocking], [2, 0]);
  });

test('Windows selected overflow metadata and embedded text retry asynchronously within one page budget',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await setup(t), record = f.row('embedded'), file = f.overflow(keyFor(record));
    const saved = { schemaVersion: 1, owner_thread_id: f.paths.threadId, record };
    fs.writeFileSync(file, asJson(saved));
    const open = fs.openSync, stat = fs.lstatSync, cancel = new AbortController();
    const busy = () => Object.assign(new Error('Busy'), { code: 'EBUSY' });
    let opens = 0, embedded = false, checks = 0, blocking = 0, elapsed = 0;
    t.mock.method(Atomics, 'wait', () => { blocking++; throw new Error('Synchronous sharing wait'); });
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === file && ++opens <= 2) {
        if (opens === 1) queueMicrotask(() => cancel.abort());
        throw busy();
      }
      return open(target, ...args);
    });
    t.mock.method(fs, 'lstatSync', (target, ...args) => {
      if (target === file && embedded && ++checks <= (elapsed ? 2 : 1)) throw busy();
      return stat(target, ...args);
    });
    const page = signal => readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId,
      sessionId: f.sessionId, signal, includeMessage: () => { embedded = true; return true; } });
    await assert.rejects(page(cancel.signal), { code: 'ABORT_ERR' });
    assert.deepEqual([opens, checks, blocking], [1, 0, 0]);
    assert.equal((await page())[0].message, record.message);
    assert.deepEqual([opens, checks, blocking], [3, 2, 0]);

    // Exhaust the metadata retry window before the embedded text is probed.
    replace(file, saved);
    opens = 1; checks = 0; embedded = false;
    t.mock.method(performance, 'now', () => {
      if (embedded) elapsed = 1001;
      return elapsed;
    });
    await assert.rejects(page(), { code: 'EBUSY' });
    assert.deepEqual([opens, checks, blocking], [3, 2, 0]);
  });

test('Windows sharing retries cover the first ledger probe and cancellable overflow index reads',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await setup(t);
    const row = f.row('probe'), other = f.row('overflow'), file = f.overflow(keyFor(other));
    f.records[keyFor(row)] = row;
    fs.writeFileSync(f.paths.file, asJson(f.ledger));
    fs.writeFileSync(file, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: other }));
    const busy = () => Object.assign(new Error('Sharing violation'), { code: 'EBUSY' });
    const stat = fs.lstatSync, open = fs.promises.open;
    let probes = 0, opens = 0;
    t.mock.method(fs, 'lstatSync', (target, ...args) => {
      if (target === f.paths.file && ++probes === 1) throw busy();
      return stat(target, ...args);
    });
    assert.equal(f.read().length, 2);
    assert.ok(probes >= 2);
    const cancel = new AbortController();
    t.mock.method(fs.promises, 'open', async (target, ...args) => {
      if (target === file && ++opens <= 2) {
        if (opens === 1) cancel.abort();
        throw busy();
      }
      return open(target, ...args);
    });
    const page = signal => readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId, signal });
    await assert.rejects(page(cancel.signal), { code: 'ABORT_ERR' });
    assert.equal(opens, 1);
    assert.deepEqual((await page()).map(record => record.message_id).sort(), ['overflow', 'probe']);
    assert.equal(opens, 3);
  });

test('C4-P2#7: manual-ledger readJson retries transient Windows sharing violations and concurrent swaps', async t => {
  const f = await setup(t);
  const record = f.row('retry-read');
  f.records[keyFor(record)] = record;
  fs.writeFileSync(f.paths.file, asJson(f.ledger));

  // 1. Concurrent atomic swap during open/read retries and returns the updated snapshot cleanly.
  const updated = structuredClone(f.ledger);
  updated.records[keyFor(record)].notice_status = 'uncertain';
  const temp = `${f.paths.file}.swap`;
  fs.writeFileSync(temp, asJson(updated));
  const origRead = fs.readSync;
  let swapped = false;
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const n = origRead(fd, ...args);
    if (!swapped) {
      swapped = true;
      // Simulate another writer completing an atomic rename before the next retry.
      try { fs.renameSync(temp, f.paths.file); } catch {
        // On Windows while fd is open, swap via copy+lstat on next retry or overwrite after close:
      }
    }
    return n;
  });
  // Use lstatSync to present temp ONCE at post-read, then return normal file on the retry so this works on both Windows and POSIX.
  const origLstat = fs.lstatSync;
  let injectedSwap = 0;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (swapped && file === f.paths.file && injectedSwap === 0) {
      injectedSwap++;
      return origLstat(temp, ...args);
    }
    return origLstat(file, ...args);
  });
  const rows = f.read();
  assert.equal(swapped, true);
  assert.equal(injectedSwap, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message_id, 'retry-read');
  fs.readSync.mock.restore();
  fs.lstatSync.mock.restore();
  if (fs.existsSync(temp)) fs.unlinkSync(temp);

  // 2. Transient Windows sharing violation on openSync retries and succeeds.
  if (process.platform === 'win32') {
    const nextLedger = structuredClone(f.ledger);
    nextLedger.records[keyFor(record)].notice_status = 'failed';
    replace(f.paths.file, nextLedger);
    const origOpen = fs.openSync;
    let hits = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === f.paths.file && ++hits <= 2) {
        throw Object.assign(new Error('Temporary sharing violation'), { code: 'EBUSY' });
      }
      return origOpen(file, ...args);
    });
    const retried = f.read();
    assert.equal(hits, 3);
    assert.equal(retried[0].notice_status, 'failed');
  }
});

test('R4-P1#1: selectedOverflow detects same-tick overflow additions/removals and updateManualEntry overflow writes without re-parsing known files', async t => {
  const f = await setup(t);
  const otherPeer = randomUUID();
  const initialSelected = f.row('sel-1', 'Initial selected overflow');
  const foreign1 = f.row('foreign-1', 'Foreign one', otherPeer);
  const foreign2 = f.row('foreign-2', 'Foreign two', otherPeer);
  for (const r of [initialSelected, foreign1, foreign2]) {
    fs.writeFileSync(f.overflow(keyFor(r)), asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: r }));
  }
  const page = () => readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId });

  // Warm the peerIndexes cache.
  assert.deepEqual((await page()).map(r => r.message_id), ['sel-1']);

  // Freeze directory lstatSync (identical mtimeNs/ctimeNs/size) to simulate Windows NTFS same-tick writes.
  const origLstat = fs.lstatSync;
  const frozenDirStat = origLstat(f.paths.directory, { bigint: true });
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (target === f.paths.directory && opts?.bigint) return frozenDirStat;
    return origLstat(target, opts);
  });

  const opened = [];
  const origAsyncOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (target, ...args) => {
    if (typeof target === 'string' && path.dirname(target) === f.paths.directory) opened.push(path.basename(target));
    return origAsyncOpen(target, ...args);
  });

  // 1. Warm read with unchanged overflow files parses zero files.
  assert.deepEqual((await page()).map(r => r.message_id), ['sel-1']);
  assert.deepEqual(opened, []);

  // 2. External creation of a new overflow file within the same frozen NTFS tick parses ONLY the new file.
  const fresh = f.row('sel-2', 'Same-tick external overflow');
  const freshFile = f.overflow(keyFor(fresh));
  fs.writeFileSync(freshFile, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: fresh }));
  assert.deepEqual((await page()).map(r => r.message_id).sort(), ['sel-1', 'sel-2']);
  assert.deepEqual(opened, [path.basename(freshFile)]);

  // 3. Removal within the same frozen NTFS tick is detected with zero re-parses of surviving files.
  opened.length = 0;
  fs.unlinkSync(freshFile);
  assert.deepEqual((await page()).map(r => r.message_id), ['sel-1']);
  assert.deepEqual(opened, []);

  // 4. updateManualEntry writing an overflow file invalidates peerIndexes and is immediately visible under the frozen directory stat.
  const padRow = f.row('pad-v1', 'Pad', otherPeer);
  f.records[keyFor(padRow)] = { ...padRow, notice_error: '' };
  const cap = 4 * 1024 * 1024;
  f.records[keyFor(padRow)].notice_error = 'x'.repeat(cap - 64 - Buffer.byteLength(asJson(f.ledger)));
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  const writtenOverflow = f.row('sel-overflow-write', 'Written via updateManualEntry');
  let overflowed = false;
  await updateManualEntry(f.paths, keyFor(writtenOverflow), () => writtenOverflow, { onOverflow: () => { overflowed = true; } });
  assert.equal(overflowed, true);
  assert.deepEqual((await page()).map(r => r.message_id).sort(), ['sel-1', 'sel-overflow-write']);

  // 5. verify() rejects an overflow file created mid-page even within the same frozen NTFS tick.
  const midPage = f.row('sel-mid-page', 'Created during visitManualPage');
  const midPageFile = f.overflow(keyFor(midPage));
  let injected = false;
  await assert.rejects(
    readManualPage({
      stateDir: f.paths.state,
      threadId: f.paths.threadId,
      sessionId: f.sessionId,
      includeMessage: () => {
        if (!injected) {
          injected = true;
          fs.writeFileSync(midPageFile, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: midPage }));
        }
        return true;
      },
    }),
    /Manual directory changed/,
  );
  assert.equal(injected, true);
});

test('R4-P2#4: per-conversation manual history rejects corrupted non-object or missing/blank session_id records in state.json', async t => {
  const f = await setup(t);
  const valid = f.row('valid-1', 'Valid entry');
  const otherPeer = randomUUID();
  const sibling = f.row('other-1', 'Other peer entry', otherPeer);

  // Baseline: healthy sibling for another peer does not break f.sessionId.
  f.records[keyFor(valid)] = valid;
  f.records[keyFor(sibling)] = sibling;
  fs.writeFileSync(f.paths.file, asJson(f.ledger));
  assert.deepEqual(f.read({ sessionId: f.sessionId }).map(r => r.message_id), ['valid-1']);
  assert.deepEqual((await readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId })).map(r => r.message_id), ['valid-1']);

  const corruptedCases = [
    ['null record', null],
    ['string primitive', 'corrupted'],
    ['numeric primitive', 42],
    ['array value', []],
    ['missing session_id', { message_id: 'bad-missing' }],
    ['non-string session_id', { message_id: 'bad-type', session_id: 123 }],
    ['empty session_id', { message_id: 'bad-empty', session_id: '' }],
    ['whitespace session_id', { message_id: 'bad-blank', session_id: '   ' }],
  ];
  const badKey = hash('corrupted-entry');
  for (const [label, badRecord] of corruptedCases) {
    const ledger = { schemaVersion: 1, owner_thread_id: f.paths.threadId, records: { [keyFor(valid)]: valid, [keyFor(sibling)]: sibling, [badKey]: badRecord } };
    fs.writeFileSync(f.paths.file, asJson(ledger));
    assert.throws(() => f.read({ sessionId: f.sessionId }), /invalid delivery entry/, `readManualRecords must reject ${label}`);
    await assert.rejects(
      readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId }),
      /invalid delivery entry/,
      `readManualPage must reject ${label}`,
    );
    const conv = await f.conversation();
    assert.equal(conv.incomplete, true, `getBridgeConversation must mark incomplete on ${label}`);
    assert.ok(conv.warnings.some(w => /Manual delivery notice metadata could not be read/.test(w)), `getBridgeConversation must warn on ${label}`);
  }
});

test('R5-P2#2: visitManualPage retries STATE_CHANGED on state, overflow index/metadata, and detached body files asynchronously, and caches verified post-retry stats', async t => {
  // 1. Concurrent atomic swaps during visitManualPage (state.json, overflow index + metadata, and detached body) retry asynchronously without Atomics.wait.
  {
    const f = await setup(t);
    const stateRow = f.row('state-swap', 'State swap text');
    stateRow.notice_status = 'pending';
    const detachedRow = f.row('detached-swap', 'Detached body text');
    const { message: _detachedMsg, ...detachedCompact } = detachedRow;
    const ovRow = f.row('ov-swap', 'Overflow embedded text');
    ovRow.notice_status = 'pending';

    f.records[keyFor(stateRow)] = stateRow;
    f.records[keyFor(detachedRow)] = detachedCompact;
    fs.writeFileSync(f.paths.file, asJson(f.ledger));

    const bodyPath = f.body(keyFor(detachedRow));
    const bodyEnvelope = { schemaVersion: 1, owner_thread_id: f.paths.threadId, fingerprint: detachedRow.fingerprint, message: detachedRow.message };
    fs.writeFileSync(bodyPath, asJson(bodyEnvelope));

    const ovPath = f.overflow(keyFor(ovRow));
    fs.writeFileSync(ovPath, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: ovRow }));

    // Prepare v2 atomic replacement files on disk.
    const nextLedger = structuredClone(f.ledger);
    nextLedger.records[keyFor(stateRow)].notice_status = 'submitted';
    const tempState = `${f.paths.file}.v2`;
    fs.writeFileSync(tempState, asJson(nextLedger));

    const nextOv = { schemaVersion: 1, owner_thread_id: f.paths.threadId, record: { ...ovRow, notice_status: 'submitted' } };
    const tempOv = `${ovPath}.v2`;
    fs.writeFileSync(tempOv, asJson(nextOv));

    const tempBody = `${bodyPath}.v2`;
    fs.writeFileSync(tempBody, JSON.stringify(bodyEnvelope) + '\n');

    const origWait = Atomics.wait;
    let blocking = 0;
    t.mock.method(Atomics, 'wait', (...args) => { blocking++; return origWait(...args); });

    const origOpen = fs.openSync;
    const origRead = fs.readSync;
    const origClose = fs.closeSync;
    const origLstat = fs.lstatSync;
    const origAsyncOpen = fs.promises.open;

    let indexMismatchInjected = false;
    t.mock.method(fs.promises, 'open', async (target, ...args) => {
      const handle = await origAsyncOpen(target, ...args);
      if (target === ovPath && !indexMismatchInjected) {
        indexMismatchInjected = true;
        const origHandleStat = handle.stat.bind(handle);
        handle.stat = async opts => {
          handle.stat = origHandleStat;
          return origLstat(tempOv, opts);
        };
      }
      return handle;
    });

    // Track open fds -> file paths so each target simulates one read-phase atomic swap cleanly on both Windows and POSIX.
    const fdToFile = new Map();
    const swaps = new Map([
      [f.paths.file, { temp: tempState, sawRead: false, injected: false, renamed: false }],
      [ovPath, { temp: tempOv, sawRead: false, injected: false, renamed: false }],
      [bodyPath, { temp: tempBody, sawRead: false, injected: false, renamed: false }],
    ]);
    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = origOpen(target, ...args);
      if (swaps.has(target)) fdToFile.set(fd, target);
      return fd;
    });
    t.mock.method(fs, 'readSync', (fd, ...args) => {
      const target = fdToFile.get(fd);
      if (target) swaps.get(target).sawRead = true;
      return origRead(fd, ...args);
    });
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      const entry = swaps.get(target);
      if (entry && entry.sawRead && !entry.injected) {
        entry.injected = true;
        return origLstat(entry.temp, opts);
      }
      return origLstat(target, opts);
    });
    t.mock.method(fs, 'closeSync', fd => {
      const target = fdToFile.get(fd);
      fdToFile.delete(fd);
      origClose(fd);
      const entry = target && swaps.get(target);
      if (entry && entry.injected && !entry.renamed) {
        entry.renamed = true;
        fs.renameSync(entry.temp, target);
      }
    });

    const records = await readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId });
    assert.equal(blocking, 0, 'visitManualPage retries must stay asynchronous without Atomics.wait');
    assert.equal(indexMismatchInjected, true);
    for (const [target, entry] of swaps) {
      assert.equal(entry.renamed, true, `expected concurrent swap retry for ${path.basename(target)}`);
    }
    const byId = new Map(records.map(r => [r.message_id, r]));
    assert.equal(byId.get('state-swap')?.notice_status, 'submitted');
    assert.equal(byId.get('state-swap')?.message, 'State swap text');
    assert.equal(byId.get('ov-swap')?.notice_status, 'submitted');
    assert.equal(byId.get('ov-swap')?.message, 'Overflow embedded text');
    assert.equal(byId.get('detached-swap')?.message, 'Detached body text', 'detached body must be retried, not dropped');

    // Warm follow-up read reuses the verified cached stats with zero opens.
    fs.promises.open.mock.restore();
    fs.openSync.mock.restore();
    fs.readSync.mock.restore();
    fs.lstatSync.mock.restore();
    fs.closeSync.mock.restore();
    const warmOpens = [];
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (typeof target === 'string' && path.dirname(target) === f.paths.directory && target.endsWith('.json')) warmOpens.push(target);
      return origOpen(target, ...args);
    });
    const warm = await readManualPage({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId });
    assert.equal(warm.length, 3);
    assert.deepEqual(warmOpens, [], 'verified post-retry stats must yield warm cache hits');

    // Exhausting the page retry window on persistent STATE_CHANGED for a detached body degrades gracefully (returns undefined -> incomplete conversation).
    fs.openSync.mock.restore();
    let fakeNow = 0;
    t.mock.method(performance, 'now', () => fakeNow);
    const staleBody = `${bodyPath}.stale`;
    fs.writeFileSync(staleBody, asJson({ ...bodyEnvelope, message: 'Stale different size text' }));
    let bodyStatHits = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === bodyPath) {
        bodyStatHits++;
        if (bodyStatHits > 1) fakeNow = 1005;
        return origLstat(staleBody, opts);
      }
      return origLstat(target, opts);
    });
    const degraded = await f.conversation();
    assert.equal(degraded.incomplete, true, 'exhausted STATE_CHANGED on detached body must degrade to incomplete instead of throwing');
    assert.ok(bodyStatHits >= 2);
  }

  // 2. Synchronous readManualRecords caches verified post-retry stats in SnapshotCache and readersForSnapshot (no stale pre-retry stat mismatch).
  {
    const f = await setup(t);
    const leg = f.row('sync-leg', 'Sync ledger text');
    const det = f.row('sync-det', 'Sync detached text');
    const { message: _detMsg, ...detCompact } = det;
    const ov = f.row('sync-ov', 'Sync overflow embedded text');

    f.records[keyFor(leg)] = leg;
    f.records[keyFor(det)] = detCompact;
    fs.writeFileSync(f.paths.file, asJson(f.ledger));

    const bodyPath = f.body(keyFor(det));
    const bodyEnvelope = { schemaVersion: 1, owner_thread_id: f.paths.threadId, fingerprint: det.fingerprint, message: det.message };
    fs.writeFileSync(bodyPath, asJson(bodyEnvelope));

    const ovPath = f.overflow(keyFor(ov));
    fs.writeFileSync(ovPath, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: ov }));

    // Stale v1 files whose distinct stats are returned ONLY on the pre-retry fileStat probe,
    // simulating an atomic rename to the current v2 files before readJson opens them.
    const staleFiles = new Map([
      [f.paths.file, `${f.paths.file}.stale`],
      [bodyPath, `${bodyPath}.stale`],
      [ovPath, `${ovPath}.stale`],
    ]);
    for (const [real, stale] of staleFiles) fs.writeFileSync(stale, fs.readFileSync(real, 'utf8') + '   \n');

    const origLstat = fs.lstatSync;
    const origOpen = fs.openSync;
    const seen = new Set();
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      const stale = staleFiles.get(target);
      if (stale && !seen.has(target)) {
        seen.add(target);
        return origLstat(stale, opts);
      }
      return origLstat(target, opts);
    });

    const first = f.read({ sessionId: f.sessionId });
    assert.equal(seen.size, 3, 'all three files must experience a pre-retry stat mismatch');
    const byId = new Map(first.map(r => [r.message_id, r]));
    assert.equal(byId.get('sync-leg')?.message, 'Sync ledger text');
    assert.equal(byId.get('sync-det')?.message, 'Sync detached text');
    assert.equal(byId.get('sync-ov')?.message, 'Sync overflow embedded text');

    // Second read MUST hit SnapshotCache for all three files (proving verified post-retry stat was stored, not stale pre-retry stat).
    fs.lstatSync.mock.restore();
    const secondOpens = [];
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (typeof target === 'string' && path.dirname(target) === f.paths.directory && target.endsWith('.json')) secondOpens.push(target);
      return origOpen(target, ...args);
    });
    const second = f.read({ sessionId: f.sessionId });
    assert.equal(second.length, 3);
    assert.deepEqual(secondOpens, [], 'SnapshotCache must store verified post-retry stats');
  }
});

test('R7-6: readersForSnapshot uses a lazy retry budget after slow cold I/O > 1 s, and async visitManualRecords/readManualRecords is bounded, cancellable, and non-blocking', async t => {
  // 1. Lazy retry budget: cold I/O > 1 s before the first STATE_CHANGED / sharing fault still retries cleanly.
  {
    const f = await setup(t);
    const rows = [f.row('lazy-1', 'First slow file'), f.row('lazy-2', 'Second contended file')];
    const files = rows.map(r => {
      const file = f.overflow(keyFor(r));
      fs.writeFileSync(file, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: r }));
      return file;
    });
    const staleByFile = new Map(files.map(file => {
      const stale = `${file}.stale`;
      fs.writeFileSync(stale, fs.readFileSync(file, 'utf8') + '   \n');
      return [path.resolve(file), stale];
    }));
    const fileSet = new Set(staleByFile.keys());

    let fakeNow = 0;
    t.mock.method(performance, 'now', () => fakeNow);
    const origOpen = fs.openSync;
    const origLstat = fs.lstatSync;
    let firstFile = null;
    let firstOpened = false;
    let injectedMismatch = false;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = origOpen(target, ...args);
      const resolved = typeof target === 'string' ? path.resolve(target) : null;
      if (resolved && fileSet.has(resolved) && !firstOpened) {
        firstFile = resolved;
        firstOpened = true;
        // Simulate > 1 s of healthy cold I/O before any contention occurs.
        fakeNow = 1500;
      }
      return fd;
    });
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      // On any other overflow file, inject one pre-open stat mismatch AFTER fakeNow >= 1500.
      const resolved = typeof target === 'string' ? path.resolve(target) : null;
      if (resolved && fileSet.has(resolved) && resolved !== firstFile && firstOpened && !injectedMismatch) {
        injectedMismatch = true;
        return origLstat(staleByFile.get(resolved), opts);
      }
      return origLstat(target, opts);
    });
    t.mock.method(Atomics, 'wait', () => {
      fakeNow += 5;
      return 'timed-out';
    });

    const result = f.read({ includeMessage: false });
    assert.equal(firstOpened, true);
    assert.equal(injectedMismatch, true);
    assert.deepEqual(result.map(r => r.message_id).sort(), ['lazy-1', 'lazy-2']);
    t.mock.restoreAll();
    for (const stale of staleByFile.values()) {
      if (fs.existsSync(stale)) fs.unlinkSync(stale);
    }
  }

  // 2. Async visitManualRecords / readManualRecords({ ..., signal }) uses fs.promises.opendir, retries asynchronously without Atomics.wait,
  // enforces maxFiles/maxBytes caps, and honors AbortController and CallDeadlineError cancellation.
  {
    const f = await setup(t);
    const rows = Array.from({ length: 5 }, (_, i) => f.row(`async-${i}`, `Async payload ${i}`));
    const ovFiles = rows.map(r => {
      const file = f.overflow(keyFor(r));
      fs.writeFileSync(file, asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: r }));
      return file;
    });

    // 2a. Non-blocking async STATE_CHANGED retry with zero Atomics.wait and fs.promises.opendir usage.
    const stale = `${ovFiles[0]}.stale`;
    fs.writeFileSync(stale, fs.readFileSync(ovFiles[0], 'utf8') + '   \n');
    const origLstat = fs.lstatSync;
    const origOpendir = fs.promises.opendir;
    let blocking = 0;
    let opendirCalls = 0;
    let injectedSwap = false;
    t.mock.method(Atomics, 'wait', () => { blocking++; throw new Error('Unexpected blocking Atomics.wait'); });
    t.mock.method(fs.promises, 'opendir', (...args) => { opendirCalls++; return origOpendir(...args); });
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (target === ovFiles[0] && !injectedSwap) {
        injectedSwap = true;
        return origLstat(stale, opts);
      }
      return origLstat(target, opts);
    });

    const ac = new AbortController();
    const allAsync = await readManualRecords({ stateDir: f.paths.state, threadId: f.paths.threadId, includeMessage: false, signal: ac.signal });
    assert.equal(blocking, 0);
    assert.equal(opendirCalls, 1);
    assert.equal(injectedSwap, true);
    assert.equal(allAsync.length, 5);
    t.mock.restoreAll();
    if (fs.existsSync(stale)) fs.unlinkSync(stale);

    // 2b. File limit cap reports incomplete: true and visits only maxFiles overflow entries.
    const cappedFiles = await readManualCatalog({
      stateDir: f.paths.state,
      threadId: f.paths.threadId,
      includeMessage: false,
      maxFiles: 2,
    });
    assert.equal(cappedFiles.incomplete, true);
    assert.equal(cappedFiles.records.length, 2);

    // 2c. Byte limit cap reports incomplete: true on cold overflow entries.
    const fBytes = await setup(t);
    let singleSize = 0;
    for (let i = 0; i < 4; i++) {
      const r = fBytes.row(`byte-${i}`, `Byte payload ${i}`);
      const payload = asJson({ schemaVersion: 1, owner_thread_id: fBytes.paths.threadId, record: r });
      fs.writeFileSync(fBytes.overflow(keyFor(r)), payload);
      singleSize = Buffer.byteLength(payload);
    }
    const visitedBytes = [];
    const byteScan = await visitManualRecords(
      fBytes.paths,
      { maxBytes: Math.floor(singleSize * 2.5) },
      entry => { visitedBytes.push(entry[1].message_id); },
    );
    assert.equal(byteScan.incomplete, true);
    assert.equal(visitedBytes.length, 2);

    // 2d. Mid-scan AbortController and CallDeadlineError cancellation stop promptly.
    const abortCtrl = new AbortController();
    const visitedAbort = [];
    await assert.rejects(
      visitManualRecords(f.paths, { signal: abortCtrl.signal }, entry => {
        visitedAbort.push(entry[1].message_id);
        if (visitedAbort.length === 2) abortCtrl.abort();
      }),
      { code: 'ABORT_ERR' },
    );
    assert.equal(visitedAbort.length, 2);

    const deadlineCall = startCall({ deadlineMs: 60_000 });
    t.after(() => deadlineCall.dispose());
    const visitedDeadline = [];
    await assert.rejects(
      visitManualRecords(f.paths, { signal: deadlineCall.signal }, entry => {
        visitedDeadline.push(entry[1].message_id);
        if (visitedDeadline.length === 2) deadlineCall.cancel(new CallDeadlineError(deadlineCall.signal));
      }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE',
    );
    assert.equal(visitedDeadline.length, 2);
  }
});

test('R10 C8-P1-2: visitManualRecords and readersForSnapshot fail closed on corrupt or key-mismatched overflow files when filtering by sessionId', async t => {
  const cases = [
    {
      name: 'key-mismatched session_id (spoofed other session)',
      mutate: (row, otherSession) => { row.session_id = otherSession; },
    },
    {
      name: 'empty/whitespace session_id',
      mutate: row => { row.session_id = '   '; },
    },
    {
      name: 'non-string session_id',
      mutate: row => { row.session_id = 42; },
    },
    {
      name: 'oversized session_id (> 512 bytes)',
      mutate: row => { row.session_id = 's'.repeat(513); },
    },
    {
      name: 'non-string message_id',
      mutate: row => { row.message_id = 999; },
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async sub => {
      const f = await setup(sub);
      const otherSession = randomUUID();

      // Seed one valid record for target sessionId and one valid overflow record for otherSession.
      const own = f.row('own-msg', 'Own message');
      fs.writeFileSync(f.overflow(keyFor(own)), asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: own }));
      const foreign = f.row('foreign-msg', 'Foreign message', otherSession);
      fs.writeFileSync(f.overflow(keyFor(foreign)), asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: foreign }));

      // Sanity check: before adding corrupt overflow, both sync and async sessionId-filtered reads skip valid foreign overflow.
      const cleanSync = f.read({ sessionId: f.sessionId });
      assert.deepEqual(cleanSync.map(r => r.message_id), ['own-msg']);
      const cleanAsync = await readManualCatalog({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId });
      assert.deepEqual(cleanAsync.records.map(r => r.message_id), ['own-msg']);

      // Now add a corrupt / key-mismatched overflow file under a valid filename key.
      const victim = f.row('corrupt-target', 'Corrupt overflow payload');
      const victimKey = keyFor(victim);
      tc.mutate(victim, otherSession);
      fs.writeFileSync(f.overflow(victimKey), asJson({ schemaVersion: 1, owner_thread_id: f.paths.threadId, record: victim }));

      // Sync path (readersForSnapshot -> readManualRecords with sessionId) MUST fail closed.
      assert.throws(
        () => f.read({ sessionId: f.sessionId }),
        /invalid delivery entry/i,
        'sync readersForSnapshot must fail closed on corrupt/key-mismatched overflow file',
      );

      // Async path (visitManualRecords -> readManualCatalog / readManualRecords with signal & sessionId) MUST fail closed.
      await assert.rejects(
        readManualCatalog({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId }),
        /invalid delivery entry/i,
        'async visitManualRecords must fail closed on corrupt/key-mismatched overflow file',
      );
      await assert.rejects(
        readManualRecords({
          stateDir: f.paths.state,
          threadId: f.paths.threadId,
          sessionId: f.sessionId,
          signal: new AbortController().signal,
        }),
        /invalid delivery entry/i,
        'async readManualRecords with signal must fail closed on corrupt/key-mismatched overflow file',
      );
    });
  }
});

test('R11 C8-P2-1: manual-ledger replaceJson writes with flush:true and invokes best-effort parent-dir fsync on POSIX after renameSync', async t => {
  const f = await setup(t);
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

  const fakeFd = 616161;
  const expectedFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0);
  const flushedWrites = [];
  const dirSyncEvents = [];
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  const origOpen = fs.openSync;
  const origFsync = fs.fsyncSync;
  const origClose = fs.closeSync;

  t.mock.method(fs, 'writeFileSync', (target, data, opts) => {
    const base = typeof target === 'string' ? path.basename(target) : '';
    if (typeof target === 'string' && path.dirname(target) === f.paths.directory &&
        (base.startsWith('body-') || base.startsWith('state.json.')) && base.endsWith('.tmp')) {
      flushedWrites.push({ target, opts });
    }
    return origWrite(target, data, opts);
  });
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (path.dirname(dst) === f.paths.directory) dirSyncEvents.push(['rename', path.basename(dst)]);
    return origRename(src, dst);
  });
  t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
    if (target === f.paths.directory) {
      dirSyncEvents.push(['open', flags]);
      return fakeFd;
    }
    return origOpen(target, flags, ...rest);
  });
  let throwOnSecondFsync = false;
  let fsyncCount = 0;
  t.mock.method(fs, 'fsyncSync', fd => {
    if (fd === fakeFd) {
      fsyncCount++;
      dirSyncEvents.push(['fsync', fd]);
      if (throwOnSecondFsync && fsyncCount >= 2) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      return;
    }
    return origFsync(fd);
  });
  t.mock.method(fs, 'closeSync', fd => {
    if (fd === fakeFd) {
      dirSyncEvents.push(['close', fd]);
      return;
    }
    return origClose(fd);
  });

  throwOnSecondFsync = true;
  const entry = f.row('flush-and-fsync', 'Durable manual text');
  const key = keyFor(entry);
  await updateManualEntry(f.paths, key, () => entry);

  assert.equal(flushedWrites.length, 2, 'both detached body and state.json writes must go through replaceJson');
  assert.ok(flushedWrites.every(w => w.opts?.flush === true && w.opts?.flag === 'wx' && w.opts?.mode === 0o600));
  assert.deepEqual(dirSyncEvents, [
    ['rename', `body-${key}.json`],
    ['open', expectedFlags],
    ['fsync', fakeFd],
    ['close', fakeFd],
    ['rename', 'state.json'],
    ['open', expectedFlags],
    ['fsync', fakeFd],
    ['close', fakeFd],
  ]);
  assert.equal(f.read({ sessionId: f.sessionId })[0].message, 'Durable manual text');
});

test('R11 C8-P1-2: visitManualRecords and readersForSnapshot fail closed on state.json records with invalid route metadata when filtering by sessionId', async t => {
  const cases = [
    {
      name: 'key-mismatched session_id (spoofed other session under valid 64-hex key)',
      build(f, otherSession) {
        const row = f.row('corrupt-state-key-mismatch', 'Tampered');
        const key = keyFor(row);
        row.session_id = otherSession;
        return [key, row];
      },
    },
    {
      name: 'non-hex map key for another session',
      build(f, otherSession) {
        return ['not-a-64-hex-key', f.row('corrupt-state-bad-key', 'Bad key', otherSession)];
      },
    },
    {
      name: 'mismatched record.app for another session',
      build(f, otherSession) {
        const row = { ...f.row('corrupt-state-wrong-app', 'Wrong app', otherSession), app: 'antigravity' };
        return [keyFor(row), row];
      },
    },
    {
      name: 'non-string record.app for another session',
      build(f, otherSession) {
        const row = { ...f.row('corrupt-state-num-app', 'Numeric app', otherSession), app: 123 };
        return [keyFor(row), row];
      },
    },
    {
      name: 'oversized session_id (> 512 bytes)',
      build(f) {
        const longSession = 's'.repeat(513);
        const row = f.row('corrupt-state-long-session', 'Long session', longSession);
        return [keyFor(row), row];
      },
    },
    {
      name: 'non-string message_id for another session',
      build(f, otherSession) {
        const row = f.row('corrupt-state-num-id', 'Numeric id', otherSession);
        const key = keyFor(row);
        row.message_id = 999;
        return [key, row];
      },
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async sub => {
      const f = await setup(sub);
      const otherSession = randomUUID();
      const own = f.row('own-state-msg', 'Own state message');
      const foreign = f.row('foreign-state-msg', 'Foreign state message', otherSession);

      // Healthy baseline: foreign record in state.json is skipped cleanly when filtering by f.sessionId.
      f.records[keyFor(own)] = own;
      f.records[keyFor(foreign)] = foreign;
      fs.writeFileSync(f.paths.file, asJson(f.ledger));
      assert.deepEqual(f.read({ sessionId: f.sessionId }).map(r => r.message_id), ['own-state-msg']);
      assert.deepEqual(
        (await readManualCatalog({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId })).records.map(r => r.message_id),
        ['own-state-msg'],
      );

      // Add the corrupt state.json entry whose session_id !== f.sessionId.
      const [badKey, badRecord] = tc.build(f, otherSession);
      const corruptLedger = {
        schemaVersion: 1,
        owner_thread_id: f.paths.threadId,
        records: { [keyFor(own)]: own, [keyFor(foreign)]: foreign, [badKey]: badRecord },
      };
      fs.writeFileSync(f.paths.file, asJson(corruptLedger));

      // Both sync readersForSnapshot and async visitManualRecords MUST fail closed instead of skipping it!
      assert.throws(
        () => f.read({ sessionId: f.sessionId }),
        /invalid delivery entry/i,
        'sync readersForSnapshot must fail closed on invalid state.json route metadata',
      );
      await assert.rejects(
        readManualCatalog({ stateDir: f.paths.state, threadId: f.paths.threadId, sessionId: f.sessionId }),
        /invalid delivery entry/i,
        'async visitManualRecords must fail closed on invalid state.json route metadata',
      );
      await assert.rejects(
        readManualRecords({
          stateDir: f.paths.state,
          threadId: f.paths.threadId,
          sessionId: f.sessionId,
          signal: new AbortController().signal,
        }),
        /invalid delivery entry/i,
        'async readManualRecords must fail closed on invalid state.json route metadata',
      );
    });
  }
});
