import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import { getBridgeConversation, listAllBridgeContacts, listBridgeContacts } from '../lib/bridge-history.mjs';
import { executeBridgeTool, PANEL_CATALOG } from '../lib/bridge-service.mjs';
import { CALL_DEADLINE_MS, CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { manualLedgerPaths, testing as manualLedgerTesting } from '../lib/manual-ledger.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { listClaudeConversations } from '../lib/providers/claude/history.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import os from 'node:os';
import { mockPipe, nativeFixture } from './native-helpers.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const ownerThreadId = 'history-view-owner';
const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-000000000010';
const otherSession = 'aaaaaaaa-bbbb-cccc-dddd-000000000011';
const MiB = 1024 * 1024;
const outgoing = (id, createdAt, more = {}) => ({ id, createdAt, direction: 'to_claude', status: 'submitted', message: id,
  route: { from: { kind: 'codex', id: ownerThreadId }, to: { kind: 'claude', id: sessionId } }, ...more });
const incoming = (id, createdAt) => ({ id, createdAt, direction: 'to_codex', status: 'submitted', message: id,
  route: { from: { kind: 'claude', id: sessionId }, to: { kind: 'codex', id: ownerThreadId } } });

function writeLedger(fixture, owner, records, { diskBytes } = {}) {
  const key = hash(owner);
  const directory = path.join(fixture.stateDir, key);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'state.json');
  const temp = `${file}.fixture.tmp`;
  const messages = Object.fromEntries(records.map((record, i) => [record?.route
    ? `route:${hash(JSON.stringify(record.route))}:${record.id}` : `record-${i}`, record]));
  fs.writeFileSync(temp, JSON.stringify({ schemaVersion: 1, key, threadId: owner, cwd: fixture.cwd, messages }));
  if (diskBytes) {
    const padding = Buffer.alloc(MiB, 0x20);
    const fd = fs.openSync(temp, 'a');
    try {
      for (let left = diskBytes - fs.fstatSync(fd).size; left > 0; left -= padding.length) {
        fs.writeSync(fd, padding, 0, Math.min(left, padding.length));
      }
    } finally { fs.closeSync(fd); }
  }
  fs.renameSync(temp, file);
  return file;
}
// Same layout as the schema-1 writer, with real message content, no oversized padding.
function writeLargeLedger(fixture, { newest = 'latest', incomingLedger = false } = {}) {
  const owner = incomingLedger ? `claude:${sessionId}` : ownerThreadId;
  const key = hash(owner);
  const directory = path.join(fixture.stateDir, key);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'state.json');
  const fd = fs.openSync(file + '.fixture.tmp', 'w');
  const message = 'ASCII with delimiters [}], and \\". '.repeat(2100).slice(0, 62990) + ' — 東京 😀';
  const body = JSON.stringify(message);
  try {
    // Put the headers after messages in one direction to exercise format independence.
    const header = JSON.stringify({ schemaVersion: 1, key, threadId: owner, cwd: fixture.cwd }).slice(1, -1);
    fs.writeSync(fd, incomingLedger ? '{\n  "messages": {' : `{${header},\n  "messages": {`);
    for (let i = 0; i < 1590; i++) {
      const record = { ...(incomingLedger ? incoming(`reply-${i}`, 2 * i + 1) : outgoing(`sent-${i}`, 2 * i)),
        message: undefined, orderAt: 2 * i + Number(incomingLedger), fingerprint: 'a'.repeat(64) };
      if (!incomingLedger && i === 1589) record.id = newest;
      const rowKey = `route:${hash(JSON.stringify(record.route))}:${record.id}`;
      fs.writeSync(fd, `${i ? ',' : ''}\n    ${JSON.stringify(rowKey)}: ${JSON.stringify(record).slice(0, -1)},"message":${body}}`);
    }
    fs.writeSync(fd, incomingLedger ? `\n  },${header}\n}\n` : '\n  }\n}\n');
  } finally { fs.closeSync(fd); }
  fs.renameSync(file + '.fixture.tmp', file);
  assert.ok(fs.statSync(file).size > 96 * MiB);
  return { file, message };
}

const args = fixture => ({ stateDir: fixture.stateDir, ownerThreadId, sessionId, projectsDir: path.join(fixture.root, 'projects'),
  registryDir: path.join(fixture.root, 'absent-registry') });
const ids = result => result.messages.map(record => record.id);

function writeManual(fixture, rows) {
  const directory = path.join(fixture.stateDir, 'manual', hash(ownerThreadId));
  fs.mkdirSync(directory, { recursive: true });
  const records = Object.fromEntries(rows.map(record => [hash(JSON.stringify([record.session_id, record.message_id])), record]));
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify({ schemaVersion: 1, owner_thread_id: ownerThreadId, records }));
}

function writeTitle(fixture, project, id, title, prefix = '') {
  const directory = path.join(args(fixture).projectsDir, project);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${id}.jsonl`), prefix + JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: title }) + '\n');
}

test('page uses only exact paths and cached file generations; catalog reuses the owner view', async t => {
  const fixture = await nativeFixture(t);
  const file = writeLedger(fixture, ownerThreadId, [outgoing('first', 1), outgoing('second', 2)]);
  const list = fsp.readdir;
  const open = fsp.open;
  let listed = 0;
  let opens = 0;
  t.mock.method(fsp, 'readdir', async (...call) => { listed++; return list(...call); });
  t.mock.method(fsp, 'open', async (...call) => { if (file === call[0]) opens++; return open(...call); });
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  assert.deepEqual(ids(first), ['second']);
  assert.deepEqual(ids(await getBridgeConversation({ ...args(fixture), limit: 1, cursor: first.next_cursor })), ['first']);
  assert.equal(listed, 0);
  assert.equal(opens, 1);
  const catalog = await listClaudeConversations(args(fixture));
  assert.equal(catalog.conversations[0].last_contact_at, 2);
  assert.equal(opens, 1);
  // Same-size legacy-style atomic replacement must invalidate even when mtime is restored.
  const prior = fs.statSync(file);
  writeLedger(fixture, ownerThreadId, [outgoing('first', 1), outgoing('latest', 3)]);
  fs.utimesSync(file, prior.atime, prior.mtime);
  assert.equal(fs.statSync(file).size, prior.size);
  assert.deepEqual(ids(await getBridgeConversation({ ...args(fixture), limit: 1 })), ['latest']);
  assert.equal((await listClaudeConversations(args(fixture))).conversations[0].last_contact_at, 3);
  assert.equal(opens, 2);
});

test('read history over the former 32 MiB cutoff without changing the ledger', async t => {
  const fixture = await nativeFixture(t);
  const file = writeLedger(fixture, ownerThreadId, [outgoing('old', 1), outgoing('new', 2)], { diskBytes: 34 * MiB });
  const before = fs.statSync(file, { bigint: true });
  assert.deepEqual(ids(await getBridgeConversation(args(fixture))), ['old', 'new']);
  assert.equal((await listClaudeConversations(args(fixture))).conversations[0].last_contact_at, 2);
  const after = fs.statSync(file, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(after.size, before.size);
});

test('real schema-1 bodies over 96 MiB page repeatedly with bounded reads', async t => {
  const fixture = await nativeFixture(t);
  const { file, message } = writeLargeLedger(fixture);
  const stat = fs.statSync(file, { bigint: true });
  const open = fsp.open;
  let opens = 0, reads = 0, maxRead = 0;
  t.mock.method(fsp, 'open', async (...call) => {
    const handle = await open(...call);
    if (call[0] === file) {
      opens++;
      const read = handle.read.bind(handle);
      t.mock.method(handle, 'read', async (buffer, offset, length, position) => {
        reads++;
        maxRead = Math.max(maxRead, length);
        return read(buffer, offset, length, position);
      });
    }
    return handle;
  });
  const delay = monitorEventLoopDelay({ resolution: 2 });
  const start = performance.now();
  delay.enable();
  let first;
  try { first = await getBridgeConversation({ ...args(fixture), limit: 1 }); }
  finally { delay.disable(); }
  const coldMs = performance.now() - start;
  assert.deepEqual(ids(first), ['latest']);
  assert.equal(first.messages[0].message, message);
  assert.deepEqual(first.warnings, []);
  const warmStart = performance.now();
  const second = await getBridgeConversation({ ...args(fixture), limit: 1, cursor: first.next_cursor });
  const third = await getBridgeConversation({ ...args(fixture), limit: 1, cursor: second.next_cursor });
  const warmMs = (performance.now() - warmStart) / 2;
  assert.deepEqual(ids(second), ['sent-1588']);
  assert.deepEqual(ids(third), ['sent-1587']);
  assert.equal(third.has_more, true);
  assert.equal((await listClaudeConversations(args(fixture))).conversations[0].last_contact_at, 3178);
  assert.equal(opens, 1);
  assert.ok(maxRead <= MiB);
  assert.ok(reads < 1590, 'reads are by window, not by row');
  assert.equal(fs.statSync(file, { bigint: true }).ctimeNs, stat.ctimeNs);
  t.diagnostic(`${stat.size} bytes, ${reads} reads (max ${maxRead} B): cold ${coldMs.toFixed(1)} ms, ` +
    `warm mean ${warmMs.toFixed(1)} ms, cold event-loop delay max ${(delay.max / 1e6).toFixed(1)} ms`);
});

test('unsafe single values cannot advance an exact history cursor', async t => {
  const fixture = await nativeFixture(t);
  const file = writeLedger(fixture, ownerThreadId, [outgoing('old', 1), outgoing('new', 2)]);
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  writeLedger(fixture, ownerThreadId, [outgoing('old', 1), outgoing('new', 2, { metadata: 'x'.repeat(3 * MiB) })]);
  const blocked = await getBridgeConversation({ ...args(fixture), cursor: first.next_cursor });
  assert.deepEqual(blocked.messages, []);
  assert.equal(blocked.next_cursor, first.next_cursor);
  assert.equal(blocked.has_more, true);
  assert.match(blocked.warnings.join(), /exceed safe history read limits/);
  assert.ok(fs.statSync(file).size > 3 * MiB);
});

test('an abort during a large read closes the handle and never admits the partial generation', async t => {
  const fixture = await nativeFixture(t);
  const { file } = writeLargeLedger(fixture);
  const controller = new AbortController();
  const open = fsp.open;
  let opens = 0, reads = 0, closes = 0;
  t.mock.method(fsp, 'open', async (...call) => {
    const handle = await open(...call);
    if (call[0] === file && ++opens === 1) {
      const read = handle.read.bind(handle);
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'read', async (...readArgs) => {
        const result = await read(...readArgs);
        if (++reads === 3) controller.abort();
        return result;
      });
      t.mock.method(handle, 'close', async () => { closes++; await close(); });
    }
    return handle;
  });
  await assert.rejects(getBridgeConversation({ ...args(fixture), signal: controller.signal }), { name: 'AbortError' });
  assert.equal(reads, 3);
  assert.equal(closes, 1);
  assert.deepEqual(ids(await getBridgeConversation({ ...args(fixture), limit: 1 })), ['latest']);
  assert.equal(opens, 2);
});

test('both large directions stay warm and a same-size replacement before publication is retried', async t => {
  const fixture = await nativeFixture(t);
  const primary = writeLargeLedger(fixture);
  const secondary = writeLargeLedger(fixture, { incomingLedger: true });
  const open = fsp.open;
  let opens = 0;
  t.mock.method(fsp, 'open', async (...call) => {
    const handle = await open(...call);
    if (++opens === 1 && call[0] === primary.file) {
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        await close(); // Windows may prevent an atomic rename over an open handle.
        const before = fs.statSync(primary.file);
        writeLargeLedger(fixture, { newest: 'swapin' });
        fs.utimesSync(primary.file, before.atime, before.mtime);
        assert.equal(fs.statSync(primary.file).size, before.size);
      });
    }
    return handle;
  });
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  assert.deepEqual(ids(first), ['reply-1589'], first.warnings.join());
  assert.equal(first.messages[0].message, secondary.message);
  assert.deepEqual(first.warnings, []);
  const second = await getBridgeConversation({ ...args(fixture), limit: 1, cursor: first.next_cursor });
  assert.deepEqual(ids(second), ['swapin']);
  assert.equal(opens, 3);
});

test('catalog can discover an unknown Claude peer after cold unrelated ledgers fill the scan budget', async t => {
  const fixture = await nativeFixture(t);
  const peerKey = hash(`claude:${sessionId}`);
  const unrelated = Array.from({ length: 32 }, (_, i) => `unrelated-codex-${i}`).filter(id => hash(id) < peerKey).slice(0, 3);
  assert.equal(unrelated.length, 3);
  for (const id of unrelated) writeLedger(fixture, id, [], { diskBytes: 30 * MiB });
  writeLargeLedger(fixture, { incomingLedger: true });
  const first = await listClaudeConversations(args(fixture));
  assert.deepEqual(first.conversations, []);
  assert.ok(first.warnings.some(warning => /scan limit.*Refresh/.test(warning)));
  const next = await listClaudeConversations(args(fixture));
  assert.deepEqual(next.conversations.map(peer => [peer.session_id, peer.last_contact_at]), [[sessionId, 3179]]);
  assert.deepEqual(next.warnings, []);
});

test('requests-only and compact ledgers survive fragmented JSON; an invalid suffix suppresses partial rows', async t => {
  const fixture = await nativeFixture(t);
  const file = writeLedger(fixture, ownerThreadId, []);
  const key = hash(ownerThreadId);
  const header = { schemaVersion: 1, key, threadId: ownerThreadId, cwd: fixture.cwd };
  fs.writeFileSync(file, JSON.stringify({ requests: { legacy: ['old', { text: '\\"}[],\n東京😀' }] }, ...header }, null, 2));
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...call) => {
    const handle = await open(...call);
    if (call[0] === file) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, 'read', (buffer, offset, length, position) => read(buffer, offset, Math.min(length, 7), position));
    }
    return handle;
  });
  const legacy = await getBridgeConversation(args(fixture));
  assert.deepEqual(legacy.messages, []);
  assert.deepEqual(legacy.warnings, []);
  const message = '\\"}[],\n\u0000東京😀';
  writeLedger(fixture, ownerThreadId, [outgoing('compact', 1, { message })]);
  const compact = await getBridgeConversation(args(fixture));
  assert.equal(compact.messages[0].message, message);
  fs.appendFileSync(file, ' [false]');
  const invalid = await getBridgeConversation(args(fixture));
  assert.deepEqual(invalid.messages, []);
  assert.match(invalid.warnings.join(), /unsafe, damaged, or use an unsupported format/);
});

test('a replacement between lstat and open retries before advancing past either direction', async t => {
  const fixture = await nativeFixture(t);
  writeLedger(fixture, ownerThreadId, [outgoing('oldest', 1), outgoing('middle', 2)]);
  const file = writeLedger(fixture, `claude:${sessionId}`, [incoming('newest', 3)]);
  const open = fsp.open;
  let replaced = false;
  t.mock.method(fsp, 'open', async (...call) => {
    if (call[0] === file && !replaced) {
      writeLedger(fixture, `claude:${sessionId}`, [incoming('newest', 3), incoming('just-added', 4)]);
      replaced = true;
    }
    return open(...call);
  });
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  assert.equal(replaced, true);
  assert.deepEqual(ids(first), ['just-added']);
  assert.deepEqual(first.warnings, []);
  const next = await getBridgeConversation({ ...args(fixture), limit: 2, cursor: first.next_cursor });
  assert.deepEqual(ids(next), ['middle', 'newest']);
});

test('a released v1 keyset boundary survives newly appended records above it', async t => {
  const fixture = await nativeFixture(t);
  writeLedger(fixture, ownerThreadId, [outgoing('older', 1), outgoing('boundary', 3), outgoing('appended', 5)]);
  writeLedger(fixture, `claude:${sessionId}`, [incoming('tie', 3), incoming('between', 2)]);
  const cursor = Buffer.from(JSON.stringify({ v: 1, owner: hash(ownerThreadId), session: hash(sessionId),
    at: 3, key: 'to_claude:boundary' })).toString('base64url');
  const earlier = await getBridgeConversation({ ...args(fixture), cursor });
  assert.deepEqual(ids(earlier), ['older', 'between']);
  assert.equal(earlier.has_more, false);
});

test('a continuation cannot skip unread messages when either ledger disappears between pages', async t => {
  const fixture = await nativeFixture(t);
  const own = writeLedger(fixture, ownerThreadId, [outgoing('oldest', 1), outgoing('latest', 3)]);
  const peer = writeLedger(fixture, `claude:${sessionId}`, [incoming('middle', 2)]);
  const page = cursor => getBridgeConversation({ ...args(fixture), historyOrder: 'commit', limit: 1, cursor });
  const first = await page();
  for (const file of [own, path.dirname(peer)]) {
    const hidden = file + '.hidden';
    fs.renameSync(file, hidden);
    const gap = await page(first.next_cursor);
    assert.deepEqual([gap.incomplete, gap.next_cursor, gap.has_more, ids(gap)], [true, first.next_cursor, true, []]);
    fs.renameSync(hidden, file);
  }
  const middle = await page(first.next_cursor);
  assert.deepEqual(ids(middle), ['middle']);
  fs.renameSync(peer, peer + '.hidden');
  const last = await page(middle.next_cursor);
  assert.deepEqual([ids(last), last.has_more, last.incomplete], [['oldest'], false, undefined]);
});

test('when bounded retry cannot verify a direction the earlier cursor can be retried', async t => {
  const fixture = await nativeFixture(t);
  writeLedger(fixture, ownerThreadId, [outgoing('older', 1), outgoing('latest', 3)]);
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  const file = writeLedger(fixture, `claude:${sessionId}`, [incoming('between', 2)]);
  const open = fsp.open;
  let replacements = 0;
  let racing = true;
  t.mock.method(fsp, 'open', async (...call) => {
    if (call[0] === file && racing) {
      replacements++;
      writeLedger(fixture, `claude:${sessionId}`, [incoming('between', 2)]);
    }
    return open(...call);
  });
  const pageArgs = { ...args(fixture), limit: 1, cursor: first.next_cursor };
  const incomplete = await getBridgeConversation(pageArgs);
  assert.equal(replacements, 3);
  assert.deepEqual(incomplete.messages, []);
  assert.equal(incomplete.next_cursor, first.next_cursor);
  assert.equal(incomplete.has_more, true);
  assert.match(incomplete.warnings.join(), /ledger changed.*Refresh/);
  racing = false;
  assert.deepEqual(ids(await getBridgeConversation(pageArgs)), ['between']);
});

test('every continuation honors the row and byte bounds without dropping the boundary row', async t => {
  const fixture = await nativeFixture(t);
  const records = Array.from({ length: 27 }, (_, i) => outgoing(`id-${String(i).padStart(2, '0')}`, i, { message: '\\'.repeat(60000) }));
  writeLedger(fixture, ownerThreadId, records);
  let cursor;
  let seen = [];
  for (let n = 0; n < 27; n++) {
    const limit = n === 0 ? 3 : 200;
    const page = await getBridgeConversation({ ...args(fixture), limit, cursor });
    const expectedCount = Math.min(limit, 8, 27 - seen.length);
    assert.equal(page.messages.length, expectedCount);
    assert.ok(page.messages.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0) <= MiB);
    seen = [...ids(page), ...seen];
    assert.equal(page.has_more, seen.length !== records.length);
    cursor = page.next_cursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, records.map(record => record.id));
});

test('R4C08: the history projection marks a pending copy claimed only when its attempt was recorded', async t => {
  const fixture = await nativeFixture(t), fingerprints = { claimed: 'b'.repeat(64), unclaimed: 'c'.repeat(64) };
  writeLedger(fixture, ownerThreadId, [outgoing('claimed', 7, { fingerprint: fingerprints.claimed }), outgoing('unclaimed', 8, { fingerprint: fingerprints.unclaimed })]);
  const pending = (id, createdAt, attempted) => ({ manual: true, message_id: id, session_id: sessionId, fingerprint: fingerprints[id], send_status: 'submitted',
    notice_status: 'pending', notice_attempted: attempted, notice_retryable: false, sender_pid: process.pid, createdAt, updatedAt: createdAt });
  writeManual(fixture, [pending('claimed', 7, true), pending('unclaimed', 8, false)]);
  const rows = Object.fromEntries((await getBridgeConversation(args(fixture))).messages.map(row => [row.id, row]));
  assert.deepEqual([rows.claimed.notice_status, rows.claimed.notice_claimed], ['pending', true]);
  assert.deepEqual([rows.unclaimed.notice_status, Object.hasOwn(rows.unclaimed, 'notice_claimed')], ['pending', false]);
});

test('a submitted manual receipt confirms only an exact unsettled handoff after restart', async t => {
  const fixture = await nativeFixture(t);
  const message = 'Accepted before exit';
  const { direction, route } = outgoing('manual', 7);
  const fingerprint = hash(JSON.stringify({ direction, message, route }));
  const primary = (id, patch) => outgoing(id, 7, { manual: true, status: 'uncertain', fingerprint, message, ...patch });
  const entries = [primary('sending', { status: 'sending', senderPid: process.pid }), primary('uncertain'),
    primary('automatic', { manual: false }), primary('body', { message: 'Different text' }),
    primary('fingerprint', { fingerprint: 'f'.repeat(64) }), primary('failed', { status: 'failed' })];
  writeLedger(fixture, ownerThreadId, entries);
  writeManual(fixture, entries.map(({ id }) => ({ manual: true, message_id: id, session_id: sessionId, fingerprint, message,
    send_status: 'submitted', notice_status: 'failed', notice_reason: 'request_rejected', notice_attempted: true,
    notice_retryable: true, sender_pid: process.pid, createdAt: 7, updatedAt: 8 })));
  const page = await getBridgeConversation(args(fixture));
  assert.equal(page.messages.length, entries.length);
  const rows = Object.fromEntries(page.messages.map(row => [row.id, row]));
  for (const id of ['sending', 'uncertain']) {
    const row = rows[id];
    assert.deepEqual([row.status, row.primary_note, row.notice_status, row.notice_retryable, row.notice_reason],
      ['submitted', 'settlement_failed', 'failed', true, 'request_rejected']);
  }
  for (const id of ['automatic', 'body', 'fingerprint', 'failed']) {
    assert.notEqual(rows[id].status, 'submitted');
    assert.equal(rows[id].primary_note, undefined);
    assert.notEqual(rows[id].notice_retryable, true);
  }
});

test('missing manual primary is a body-free omission; exact text and fingerprint restore the row', async t => {
  const fixture = await nativeFixture(t);
  const fingerprint = 'a'.repeat(64);
  const row = { manual: true, message_id: 'manual', session_id: sessionId, fingerprint, send_status: 'submitted', notice_status: 'submitted',
    notice_attempted: true, sender_pid: process.pid, createdAt: 7, updatedAt: 8 };
  writeManual(fixture, [row, { ...row, session_id: otherSession, send_status: 'uncertain' }]);
  const page = await getBridgeConversation(args(fixture));
  assert.deepEqual(page.messages, []);
  assert.match(page.warnings.join(), /confirmed without matching saved message text: 1.*do not resend/);
  assert.doesNotMatch(JSON.stringify(page), new RegExp(fingerprint));
  const catalog = await listClaudeConversations(args(fixture));
  assert.deepEqual(catalog.conversations.map(peer => [peer.session_id, peer.last_contact_at]), [[sessionId, 7]]);
  writeLedger(fixture, ownerThreadId, [outgoing('manual', 7, { fingerprint, message: 'Body from primary only.' })]);
  const joined = await getBridgeConversation(args(fixture));
  assert.deepEqual(joined.warnings, []);
  assert.equal(joined.messages[0].message, 'Body from primary only.');
  assert.equal(joined.messages[0].notice_status, 'submitted');
  writeLedger(fixture, ownerThreadId, []);
  const message = 'Verified manual body without a primary copy.';
  const route = outgoing('manual', 7).route;
  writeManual(fixture, [{ ...row, message, fingerprint: hash(JSON.stringify({ direction: 'to_claude', message, route })) }]);
  const shadow = await getBridgeConversation(args(fixture));
  assert.deepEqual(shadow.warnings, []); assert.equal(shadow.messages.length, 1);
  assert.equal(shadow.messages[0].message, message); assert.equal(shadow.messages[0].notice_status, 'submitted');
  writeLedger(fixture, ownerThreadId, [outgoing('newest', 9), outgoing('oldest', 3)]);
  const first = await getBridgeConversation({ ...args(fixture), limit: 1 });
  assert.deepEqual(ids(first), ['newest']);
  const folder = path.join(fixture.stateDir, 'manual'), backup = path.join(fixture.root, 'manual-backup');
  fs.renameSync(folder, backup); fs.writeFileSync(folder, 'not a directory');
  const interrupted = await getBridgeConversation({ ...args(fixture), cursor: first.next_cursor });
  assert.deepEqual(ids(interrupted), []); assert.equal(interrupted.next_cursor, first.next_cursor);
  fs.unlinkSync(folder); fs.renameSync(backup, folder);
  assert.deepEqual(ids(await getBridgeConversation({ ...args(fixture), cursor: interrupted.next_cursor })), ['oldest', 'manual']);
});

test('history distinguishes unverifiable, invalid and unassignable history without printing file paths', async t => {
  const fixture = await nativeFixture(t);
  const file = writeLedger(fixture, ownerThreadId, [outgoing('valid', 1), null, { id: 'no-route' }]);
  const valid = await getBridgeConversation(args(fixture));
  assert.deepEqual(ids(valid), ['valid']);
  assert.match(valid.warnings.join(), /invalid or duplicate/);
  assert.match(valid.warnings.join(), /lack exact routing/);
  const lstat = fsp.lstat;
  let deny = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...call) => {
    const handle = await open(...call);
    if (call[0] === file) {
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => { await close(); deny = true; });
    }
    return handle;
  });
  t.mock.method(fsp, 'lstat', async (...call) => {
    if (deny && call[0] === fixture.stateDir) throw Object.assign(new Error(fixture.stateDir), { code: 'EACCES' });
    return lstat(...call);
  });
  writeLedger(fixture, ownerThreadId, [outgoing('new', 2)]);
  const inaccessible = await getBridgeConversation(args(fixture));
  assert.deepEqual(inaccessible.messages, []);
  assert.match(inaccessible.warnings.join(), /directory could not be verified/);
  assert.doesNotMatch(inaccessible.warnings.join(), /directory changed/);
  assert.ok(!inaccessible.warnings.join().includes(fixture.stateDir));
  deny = false;
  t.mock.restoreAll();
  fs.writeFileSync(file, '{damaged and secret');
  const invalid = await getBridgeConversation(args(fixture));
  assert.match(invalid.warnings.join(), /unsafe, damaged, or use an unsupported format/);
  assert.doesNotMatch(invalid.warnings.join(), /secret|changed/);
});

test('slow Claude metadata discovery yields to live providers and resumes without losing projects', async t => {
  const fixture = await nativeFixture(t);
  const catalog = args(fixture);
  const projects = ['slow-a', 'slow-b'].sort((a, b) => hash(a).localeCompare(hash(b)));
  writeTitle(fixture, projects[0], sessionId, 'First');
  writeTitle(fixture, projects[1], otherSession, 'Next');
  const call = startCall({ deadlineMs: 30_000 });
  t.after(() => call.dispose());
  const now = performance.now.bind(performance);
  const open = fsp.opendir;
  let spent = 0;
  t.mock.method(performance, 'now', () => now() + spent);
  t.mock.method(fsp, 'opendir', async (dir, ...args) => {
    if (path.basename(dir) === projects[0]) spent = 11_000;
    return open(dir, ...args);
  });
  const first = await listClaudeConversations({ ...catalog, signal: call.signal });
  assert.deepEqual(first.conversations.map(row => row.session_id), [sessionId]);
  assert.ok(first.next_cursor);
  const next = await listClaudeConversations({ ...catalog, cursor: first.next_cursor });
  assert.deepEqual(next.conversations.map(row => row.session_id), [otherSession]);
  assert.equal(next.next_cursor, null);
});

test('native bounded discovery yields a cursor even when the first catalog window is empty', async t => {
  const fixture = await nativeFixture(t);
  const projects = Array.from({ length: 257 }, (_, i) => `project-${String(i).padStart(3, '0')}`).sort((a, b) => hash(a).localeCompare(hash(b)));
  for (const project of projects) fs.mkdirSync(path.join(args(fixture).projectsDir, project), { recursive: true });
  writeTitle(fixture, projects.at(-1), sessionId, 'Hidden archived title');
  const catalog = args(fixture);
  const first = await listClaudeConversations(catalog);
  assert.deepEqual(first.conversations, []);
  assert.equal(typeof first.next_cursor, 'string');
  assert.match(first.warnings.join(), /catalog scan is incomplete/);
  await assert.rejects(listClaudeConversations({ ...catalog, ownerThreadId: 'different', cursor: first.next_cursor }), /Invalid Claude catalog cursor/);
  const next = await listClaudeConversations({ ...catalog, cursor: first.next_cursor });
  assert.deepEqual(next.conversations.map(peer => peer.session_id), [sessionId]);
  assert.equal(next.next_cursor, null);
});

test('a native UTF-8 title spanning adjacent windows is retained', async t => {
  const fixture = await nativeFixture(t);
  const title = 'Résumé — 東京';
  const head = ' '.repeat(65536 - 19) + '\n';
  writeTitle(fixture, 'project', sessionId, title, head);
  const result = await listClaudeConversations(args(fixture));
  assert.deepEqual(result.conversations.map(peer => peer.title), [title]);
});

test('native titles keep complete graphemes and the original NFC or NFD spelling', async t => {
  const fixture = await nativeFixture(t);
  writeTitle(fixture, 'project', sessionId, 'a'.repeat(510) + '👩‍💻');
  writeTitle(fixture, 'project', otherSession, 'é'.repeat(255) + '😀');
  const result = await listClaudeConversations(args(fixture));
  assert.equal(result.conversations.find(peer => peer.session_id === sessionId).title, 'a'.repeat(510));
  assert.equal(result.conversations.find(peer => peer.session_id === otherSession).title, 'é'.repeat(255) + '😀');
});

test('native final root verification reports access failure, not a move', async t => {
  const fixture = await nativeFixture(t);
  writeTitle(fixture, 'project', randomUUID(), 'Do not return this title under an unverifiable root');
  writeLedger(fixture, ownerThreadId, []);
  const list = fsp.readdir;
  const stat = fsp.lstat;
  let deny = false;
  t.mock.method(fsp, 'readdir', async (...call) => {
    if (call[0] === fixture.stateDir) deny = true;
    return list(...call);
  });
  t.mock.method(fsp, 'lstat', async (...call) => {
    if (deny && call[0] === args(fixture).projectsDir) throw Object.assign(new Error('Injected access failure'), { code: 'EACCES' });
    return stat(...call);
  });
  const result = await listClaudeConversations(args(fixture));
  assert.deepEqual(result.conversations, []);
  assert.match(result.warnings.join(), /metadata directory could not be verified/);
  assert.doesNotMatch(result.warnings.join(), /directory changed/);
});

test('R4-4: scanNative bounds stopAt without a call deadline and on initial bridge_panel open while keeping heterogeneous coalesced waiters clean', async t => {
  // 4a. Direct listClaudeConversations without a deadline-bearing signal (undefined and plain AbortController) still yields at CALL_DEADLINE_MS / 3.
  for (const label of ['no-signal', 'plain-abort-signal']) {
    await t.test(`direct scanNative bounds stopAt (${label})`, async sub => {
      const fixture = await nativeFixture(sub);
      const catalog = args(fixture);
      const projects = ['bound-a', 'bound-b'].sort((a, b) => hash(a).localeCompare(hash(b)));
      writeTitle(fixture, projects[0], sessionId, 'First Bound');
      writeTitle(fixture, projects[1], otherSession, 'Second Bound');
      const now = performance.now.bind(performance);
      const open = fsp.opendir;
      let spent = 0;
      sub.mock.method(performance, 'now', () => now() + spent);
      sub.mock.method(fsp, 'opendir', async (dir, ...rest) => {
        if (path.basename(dir) === projects[0]) spent = Math.ceil(CALL_DEADLINE_MS / 3) + 500;
        return open(dir, ...rest);
      });
      const signal = label === 'plain-abort-signal' ? new AbortController().signal : undefined;
      const first = await listClaudeConversations({ ...catalog, signal });
      assert.deepEqual(first.conversations.map(row => row.session_id), [sessionId]);
      assert.equal(typeof first.next_cursor, 'string');
      spent = 0;
      const next = await listClaudeConversations({ ...catalog, cursor: first.next_cursor, signal });
      assert.deepEqual(next.conversations.map(row => row.session_id), [otherSession]);
      assert.equal(next.next_cursor, null);
    });
  }

  // 4b. Initial bridge_panel open (through runCoalescedPanelScan) gives scanNative a finite CALL_DEADLINE_MS budget
  // without shrinking upstream to a leader's shorter deadline.
  for (const mode of ['default-deadline', 'shorter-deadline']) {
    await t.test(`bridge_panel initial scan yields (${mode})`, async sub => {
      const fixture = await nativeFixture(sub);
      const claudeConfigDir = path.join(fixture.root, 'claude-config');
      const projectsDir = path.join(claudeConfigDir, 'projects');
      const registryDir = path.join(fixture.root, 'absent-registry');
      fs.mkdirSync(projectsDir, { recursive: true });
      fs.mkdirSync(registryDir, { recursive: true });
      const projects = ['panel-slow-a', 'panel-slow-b'].sort((a, b) => hash(a).localeCompare(hash(b)));
      for (const [proj, id, title] of [[projects[0], sessionId, 'Panel First'], [projects[1], otherSession, 'Panel Next']]) {
        const dir = path.join(projectsDir, proj);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: title }) + '\n');
      }
      const panelCtx = {
        stateDir: fixture.stateDir,
        registryDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: `panel-r4-4-${mode}-${randomUUID()}` } },
        env: {
          CODEX_APP_TOOLS_PIPE_PATH: process.platform === 'win32'
            ? `\\\\.\\pipe\\r4-4-panel-${randomUUID()}`
            : path.join(fixture.root, 'r4-4-panel.sock'),
          CLAUDE_CONFIG_DIR: claudeConfigDir,
          MULTI_AGENT_BRIDGE_DAEMON: 'off',
        },
        antigravity: { async list() { return { conversations: [], warnings: [] }; } },
      };
      const call = mode === 'shorter-deadline' ? startCall({ deadlineMs: 30_000 }) : null;
      if (call) sub.after(() => call.dispose());
      const now = performance.now.bind(performance);
      const open = fsp.opendir;
      let spent = 0;
      const jumpMs = Math.ceil(CALL_DEADLINE_MS / 3) + 500;
      sub.mock.method(performance, 'now', () => now() + spent);
      sub.mock.method(fsp, 'opendir', async (dir, ...rest) => {
        if (path.basename(dir) === projects[0]) spent = jumpMs;
        return open(dir, ...rest);
      });
      const first = await executeBridgeTool('bridge_panel', {}, call ? { ...panelCtx, signal: call.signal } : panelCtx);
      const firstIds = first[PANEL_CATALOG].sessions.filter(s => s.app === 'claude').map(s => s.session_id);
      assert.deepEqual(firstIds, [sessionId]);
      assert.equal(typeof first[PANEL_CATALOG].next_cursor, 'string');
      assert.deepEqual(first[PANEL_CATALOG].pending_cursor_apps, ['claude']);

      spent = 0;
      const next = await executeBridgeTool('bridge_panel', { cursor: first[PANEL_CATALOG].next_cursor }, panelCtx);
      const nextIds = next[PANEL_CATALOG].sessions.filter(s => s.app === 'claude').map(s => s.session_id);
      assert.deepEqual(nextIds, [otherSession]);
      assert.equal(next[PANEL_CATALOG].next_cursor, null);
    });
  }

  // 4c. Heterogeneous waiter coalescing: short-deadline waiter 1 expiring must not poison upstream for concurrent longer-deadline waiter 2,
  // while a solo short-deadline waiter expiring immediately cancels upstream.
  await t.test('short-deadline waiter 1 expiring lets concurrent longer-deadline waiter 2 succeed without redundant scan', async sub => {
    const fixture = await nativeFixture(sub);
    const claudeConfigDir = path.join(fixture.root, 'claude-config');
    const registryDir = path.join(fixture.root, 'absent-registry');
    fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
    fs.mkdirSync(registryDir, { recursive: true });
    let listAttempts = 0;
    let firstStartedResolve;
    let releaseScan;
    let upstreamAborted = false;
    const firstStarted = new Promise(resolve => { firstStartedResolve = resolve; });
    const antigravity = {
      async list({ signal }) {
        listAttempts++;
        firstStartedResolve?.();
        return new Promise((resolve, reject) => {
          releaseScan = () => resolve({
            conversations: [{ conversation_id: 'ag-r4-4-waiter2', title: 'Waiter 2 Survived', status: 'idle', updated_at: '2026-12-28T10:00:00Z' }],
            warnings: [],
          });
          signal.addEventListener('abort', () => {
            upstreamAborted = true;
            reject(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
      },
    };
    const panelCtx = {
      stateDir: fixture.stateDir,
      registryDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: `panel-r4-4-hetero-${randomUUID()}` } },
      env: {
        CODEX_APP_TOOLS_PIPE_PATH: process.platform === 'win32'
          ? `\\\\.\\pipe\\r4-4-hetero-${randomUUID()}`
          : path.join(fixture.root, 'r4-4-hetero.sock'),
        CLAUDE_CONFIG_DIR: claudeConfigDir,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
      antigravity,
    };
    const shortCall = startCall({ deadlineMs: 5_000 });
    sub.after(() => shortCall.dispose());
    const p1 = executeBridgeTool('bridge_panel', {}, { ...panelCtx, signal: shortCall.signal });
    await firstStarted;
    const p2 = executeBridgeTool('bridge_panel', {}, panelCtx);
    await new Promise(resolve => setImmediate(resolve));
    shortCall.cancel(new CallDeadlineError(shortCall.signal));

    await assert.rejects(p1, err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'route');
    assert.equal(upstreamAborted, false, 'expiring leader must not abort upstream while waiter 2 is still waiting');
    releaseScan();
    const r2 = await p2;
    assert.deepEqual(r2.sessions.map(s => s.session_id), ['ag-r4-4-waiter2']);
    assert.equal(listAttempts, 1, 'waiter 2 reuses the single in-flight scan without a redundant retry');

    // Solo short-deadline waiter expiring immediately cancels upstream when entry.waiters drops to 0.
    let soloStartedResolve;
    let soloAbortedResolve;
    const soloStarted = new Promise(resolve => { soloStartedResolve = resolve; });
    const soloAborted = new Promise(resolve => { soloAbortedResolve = resolve; });
    const soloCtx = {
      ...panelCtx,
      metadata: { 'x-codex-turn-metadata': { thread_id: `panel-r4-4-solo-${randomUUID()}` } },
      antigravity: {
        async list({ signal }) {
          soloStartedResolve();
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              soloAbortedResolve(true);
              reject(signal.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      },
    };
    const soloCall = startCall({ deadlineMs: 5_000 });
    sub.after(() => soloCall.dispose());
    const pSolo = executeBridgeTool('bridge_panel', {}, { ...soloCtx, signal: soloCall.signal });
    await soloStarted;
    soloCall.cancel(new CallDeadlineError(soloCall.signal));
    await assert.rejects(pSolo, err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'route');
    assert.equal(await soloAborted, true, 'solo waiter expiry must immediately cancel upstream');
  });
});

test('R5-P1-1: expired deadline during verifiedClaudeSessions throws CallDeadlineError instead of swallowing into zero live sessions, and bridge-history preserves BRIDGE_DEADLINE', async t => {
  const fixture = await nativeFixture(t);
  const catalog = args(fixture);

  // 1. Expired deadline during verifiedClaudeSessions inside listClaudeConversations must throw CallDeadlineError (not swallow into warning + empty live sessions).
  const registryDir = path.join(fixture.root, 'live-registry');
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd: fixture.cwd,
    name: 'Live Session',
  }));
  const keyHash = hash(canonicalClaudeSocket(pipe.pipePath));
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: 'a'.repeat(32),
    [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
    pidDomain,
  }));

  const deadlineCall = startCall({ deadlineMs: 40 });
  t.after(() => deadlineCall.dispose());
  await assert.rejects(
    listClaudeConversations({
      ...catalog,
      registryDir,
      signal: deadlineCall.signal,
      probe: (_pid, { signal } = {}) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('aborted'));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
    }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );

  // Explicit client abort during verifiedClaudeSessions also propagates AbortError instead of swallowing into a warning.
  const clientAc = new AbortController();
  await assert.rejects(
    listClaudeConversations({
      ...catalog,
      registryDir,
      signal: clientAc.signal,
      probe: (_pid, { signal } = {}) => new Promise((_resolve, reject) => {
        setTimeout(() => clientAc.abort(), 20);
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      }),
    }),
    err => err.name === 'AbortError' && err.code === 'ABORT_ERR' && reasonOf(err) === 'cancelled',
  );

  // 2. bridge-history.mjs preserves CallDeadlineError (code: 'BRIDGE_DEADLINE', reasonOf === 'deadline') on expired deadline at entry and mid-read.
  const expiredCall = startCall({ deadlineMs: 0, startedAt: performance.now() - 10 });
  t.after(() => expiredCall.dispose());
  await assert.rejects(
    getBridgeConversation({ ...catalog, signal: expiredCall.signal }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );
  await assert.rejects(
    listAllBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId, signal: expiredCall.signal }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );
  await assert.rejects(
    listBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId, signal: expiredCall.signal }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );

  // Mid-read deadline expiry in getBridgeConversation preserves BRIDGE_DEADLINE and closes the handle.
  const { file } = writeLargeLedger(fixture);
  const midCall = startCall({ deadlineMs: 60_000 });
  t.after(() => midCall.dispose());
  const open = fsp.open;
  let reads = 0;
  let closes = 0;
  t.mock.method(fsp, 'open', async (...callArgs) => {
    const handle = await open(...callArgs);
    if (callArgs[0] === file) {
      const read = handle.read.bind(handle);
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'read', async (...readArgs) => {
        const result = await read(...readArgs);
        if (++reads === 2) midCall.cancel(new CallDeadlineError(midCall.signal));
        return result;
      });
      t.mock.method(handle, 'close', async () => { closes++; await close(); });
    }
    return handle;
  });
  await assert.rejects(
    getBridgeConversation({ ...catalog, signal: midCall.signal }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );
  assert.equal(reads, 2);
  assert.equal(closes, 1);
});

test('R5-P2-4: invalid Claude catalog cursor throws failure tagged with reason=invalid_argument', async t => {
  const fixture = await nativeFixture(t);
  const catalog = args(fixture);
  const wrongVersion = Buffer.from(JSON.stringify({ v: 2, scope: '0'.repeat(64), project: '0'.repeat(64), file: '' })).toString('base64url');
  const wrongScope = Buffer.from(JSON.stringify({ v: 1, scope: 'f'.repeat(64), project: '0'.repeat(64), file: '' })).toString('base64url');
  for (const badCursor of ['', 'not!valid', 'bm90LWpzb24', wrongVersion, wrongScope]) {
    await assert.rejects(
      listClaudeConversations({ ...catalog, cursor: badCursor }),
      err => err instanceof Error && err.reason === 'invalid_argument' && reasonOf(err) === 'invalid_argument' && /Invalid Claude catalog cursor/.test(err.message),
      `cursor ${JSON.stringify(badCursor)} must fail with invalid_argument`,
    );
  }
});

test('R7-6: listAllBridgeContacts uses bounded async cancellable manual catalog scanning and never swallows deadline or cancellation', async t => {
  const fixture = await nativeFixture(t);
  const paths = manualLedgerPaths(fixture.stateDir, ownerThreadId, hash(ownerThreadId));
  fs.mkdirSync(paths.directory, { recursive: true });
  const peerIds = Array.from({ length: 6 }, () => randomUUID());
  for (let i = 0; i < peerIds.length; i++) {
    const sid = peerIds[i];
    const message = `Manual overflow contact ${i}`;
    const route = { from: { kind: 'codex', id: ownerThreadId }, to: { kind: 'claude', id: sid } };
    const record = {
      message_id: `ov-cat-${i}`,
      session_id: sid,
      fingerprint: hash(JSON.stringify({ direction: 'to_claude', message, route })),
      manual: true,
      send_status: 'submitted',
      notice_status: 'submitted',
      notice_attempted: true,
      sender_pid: process.pid,
      createdAt: 100 + i,
      updatedAt: 101 + i,
    };
    const key = hash(JSON.stringify([sid, record.message_id]));
    fs.writeFileSync(
      path.join(paths.directory, `overflow-${key}.json`),
      JSON.stringify({ schemaVersion: 1, owner_thread_id: ownerThreadId, record }, null, 2) + '\n',
    );
  }

  // 1. File cap sets SCAN_LIMIT warning while keeping partial contacts discovered up to the limit.
  const savedLimits = { ...manualLedgerTesting.catalogLimits };
  t.after(() => Object.assign(manualLedgerTesting.catalogLimits, savedLimits));
  manualLedgerTesting.catalogLimits.maxFiles = 2;
  const fileLimited = await listAllBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId });
  assert.equal(fileLimited.byApp.get('claude').contacts.size, 2);
  assert.ok(fileLimited.warnings.some(w => /scan limit/i.test(w)), `expected SCAN_LIMIT warning, got ${JSON.stringify(fileLimited.warnings)}`);

  // 2. Byte cap sets SCAN_LIMIT warning on cold reads while preserving contacts within budget.
  manualLedgerTesting.catalogLimits.maxFiles = savedLimits.maxFiles;
  const freshOwner = `manual-byte-cap-${randomUUID()}`;
  const freshPaths = manualLedgerPaths(fixture.stateDir, freshOwner, hash(freshOwner));
  fs.mkdirSync(freshPaths.directory, { recursive: true });
  let oneFileSize = 0;
  for (let i = 0; i < 4; i++) {
    const sid = randomUUID();
    const message = `Byte capped ${i}`;
    const route = { from: { kind: 'codex', id: freshOwner }, to: { kind: 'claude', id: sid } };
    const record = {
      message_id: `ov-bytes-${i}`,
      session_id: sid,
      fingerprint: hash(JSON.stringify({ direction: 'to_claude', message, route })),
      manual: true,
      send_status: 'submitted',
      notice_status: 'submitted',
      notice_attempted: true,
      sender_pid: process.pid,
      createdAt: 200 + i,
      updatedAt: 201 + i,
    };
    const key = hash(JSON.stringify([sid, record.message_id]));
    const filePath = path.join(freshPaths.directory, `overflow-${key}.json`);
    const payload = JSON.stringify({ schemaVersion: 1, owner_thread_id: freshOwner, record }, null, 2) + '\n';
    fs.writeFileSync(filePath, payload);
    oneFileSize = Buffer.byteLength(payload);
  }
  manualLedgerTesting.catalogLimits.maxBytes = Math.floor(oneFileSize * 2.5);
  const byteLimited = await listAllBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId: freshOwner });
  assert.equal(byteLimited.byApp.get('claude').contacts.size, 2);
  assert.ok(byteLimited.warnings.some(w => /scan limit/i.test(w)));
  Object.assign(manualLedgerTesting.catalogLimits, savedLimits);

  // 3. Mid-scan BRIDGE_DEADLINE and AbortController cancellation propagate (never swallowed into manualWarning).
  const origOpendir = fsp.opendir;
  let mode = 'deadline';
  const deadlineCall = startCall({ deadlineMs: 60_000 });
  t.after(() => deadlineCall.dispose());
  const abortController = new AbortController();
  t.mock.method(fsp, 'opendir', async (dirPath, ...rest) => {
    const dir = await origOpendir(dirPath, ...rest);
    if (dirPath !== paths.directory) return dir;
    const origIter = dir[Symbol.asyncIterator].bind(dir);
    dir[Symbol.asyncIterator] = async function* () {
      let seen = 0;
      for await (const entry of origIter()) {
        if (++seen === 2) {
          if (mode === 'deadline') deadlineCall.cancel(new CallDeadlineError(deadlineCall.signal));
          else abortController.abort();
        }
        yield entry;
      }
    };
    return dir;
  });

  await assert.rejects(
    listAllBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId, signal: deadlineCall.signal }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && reasonOf(err) === 'deadline',
  );

  mode = 'abort';
  await assert.rejects(
    listAllBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId, signal: abortController.signal }),
    err => err.name === 'AbortError' && err.code === 'ABORT_ERR',
  );
});
