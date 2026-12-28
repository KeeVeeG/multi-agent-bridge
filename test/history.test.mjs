import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { listClaudeConversations } from '../lib/providers/claude/history.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { getBridgeConversation, listBridgeContacts } from '../lib/bridge-history.mjs';
import { createSession, recordMessage, finishMessage, updateSession } from '../lib/store.mjs';
import os from 'node:os';
import { mockPipe, nativeFixture } from './native-helpers.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function ledger(fixture, owner) {
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  return createSession({ stateDir: fixture.stateDir, threadId: owner, cwd: fixture.cwd });
}
function message(session, from, to, id, text, status = 'submitted', manual = false) {
  const route = { from, to };
  const saved = recordMessage(session, { id, direction: `to_${to.kind}`, message: text, route, manual }).message;
  return finishMessage(session, saved.id, { route, status });
}
function writeHistory(project, sessionId, records, newline = true) {
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), records.map(value => JSON.stringify(value)).join('\n') + (newline ? '\n' : ''));
}

test('bridge exchange joins both directions only for the exact owner and Claude route', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const otherSession = randomUUID();
  const outgoing = ledger(fixture, 'owning-task');
  const incoming = ledger(fixture, `claude:${sessionId}`);
  const unrelated = ledger(fixture, 'another-task');
  message(outgoing, { kind: 'codex', id: 'owning-task' }, { kind: 'claude', id: sessionId }, 'outgoing', 'Full user message.\nUnicode: こんにちは', 'submitted', true);
  message(incoming, { kind: 'claude', id: sessionId }, { kind: 'codex', id: 'owning-task' }, 'incoming', 'Full Claude reply.', 'uncertain');
  message(outgoing, { kind: 'codex', id: 'owning-task' }, { kind: 'claude', id: otherSession }, 'elsewhere', 'Other recipient');
  message(incoming, { kind: 'claude', id: sessionId }, { kind: 'codex', id: 'another-task' }, 'other-owner', 'Reply for another owner');
  message(unrelated, { kind: 'codex', id: 'owning-task' }, { kind: 'claude', id: sessionId }, 'spoofed-owner', 'Do not expose a misowned record');
  const result = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'owning-task', sessionId });
  assert.deepEqual(result.messages.map(value => value.id).sort(), ['incoming', 'outgoing']);
  assert.equal(result.messages.find(value => value.id === 'incoming').status, 'uncertain');
  assert.equal(result.messages.find(value => value.id === 'outgoing').manual, true);
  assert.equal(result.messages.find(value => value.id === 'outgoing').message, 'Full user message.\nUnicode: こんにちは');
  assert.doesNotMatch(JSON.stringify(result), /fingerprint|senderPid|procStart|spoofed-owner|Other recipient|Reply for another owner/);
  assert.equal(result.next_cursor, null);
  assert.equal(result.has_more, false);
});

test('the local panel excludes SSH deliveries with the same owning thread UUID', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const ownerThreadId = randomUUID();
  const outgoing = ledger(fixture, ownerThreadId);
  const incoming = ledger(fixture, `claude:${sessionId}`);
  const claude = { kind: 'claude', id: sessionId };
  const local = { kind: 'codex', id: ownerThreadId };
  message(incoming, claude, local, 'same-id', 'Reply to the local owner.');
  for (const host_id of ['ssh:host-a', 'ssh:host-b']) {
    message(incoming, claude, { ...local, host_id }, 'same-id', `Reply to ${host_id}.`);
    message(outgoing, { ...local, host_id }, claude, 'remote-outgoing', `From ${host_id}.`);
  }
  const result = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId, sessionId });
  assert.deepEqual(result.messages.map(record => [record.id, record.message]), [['same-id', 'Reply to the local owner.']]);
  const exchange = await listBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId });
  assert.deepEqual([...exchange.contacts], [[sessionId, result.messages[0].created_at]], 'catalog activity must also exclude same-UUID SSH routes');
});

test('history pagination reaches every message once even when timestamps and IDs overlap across directions', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const outgoing = ledger(fixture, 'pagination-owner');
  const incoming = ledger(fixture, `claude:${sessionId}`);
  for (let index = 0; index < 12; index++) {
    const id = `message-${String(index).padStart(2, '0')}`;
    message(outgoing, { kind: 'codex', id: 'pagination-owner' }, { kind: 'claude', id: sessionId }, id, `out ${index}`);
    message(incoming, { kind: 'claude', id: sessionId }, { kind: 'codex', id: 'pagination-owner' }, id, `in ${index}`);
  }
  for (const session of [outgoing, incoming]) updateSession(session, state => {
    for (const value of Object.values(state.messages)) { delete value.orderAt; value.createdAt = 123456; } // old-format timestamps
  });
  const complete = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'pagination-owner', sessionId, limit: 200 });
  let cursor;
  let collected = [];
  do {
    const page = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'pagination-owner', sessionId, limit: 3, cursor });
    collected = [...page.messages, ...collected];
    cursor = page.next_cursor;
    assert.equal(page.has_more, cursor !== null);
  } while (cursor);
  assert.deepEqual(collected, complete.messages);
  assert.equal(collected.length, 24);
  const first = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'pagination-owner', sessionId, limit: 1 });
  await assert.rejects(getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'another-owner', sessionId, cursor: first.next_cursor }), /Invalid conversation cursor/);
  await assert.rejects(getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'pagination-owner', sessionId: randomUUID(), cursor: first.next_cursor }), /Invalid conversation cursor/);
  await assert.rejects(getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'pagination-owner', sessionId, cursor: '../state.json' }), /Invalid conversation cursor/);
});

const native = { skip: !['win32', 'darwin'].includes(process.platform) && 'Verified native Claude process identity supports Windows and macOS.' };
const START = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const DOMAIN = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
for (const entrypoint of ['claude-desktop', 'cli', 'sdk-cli']) test(`catalog indexes ${entrypoint} live sessions and bounded native metadata without returning transcript text`, native, async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const oldSession = randomUUID();
  const projectsDir = path.join(fixture.root, 'projects');
  const project = path.join(projectsDir, 'encoded-project');
  const secret = 'SECRET_NATIVE_TRANSCRIPT';
  writeHistory(project, sessionId, [
    { type: 'user', sessionId, cwd: fixture.cwd, timestamp: '2026-01-02T03:04:05Z', message: { content: secret } },
    { type: 'custom-title', sessionId, customTitle: 'Old native title' },
    { type: 'assistant', sessionId, message: { content: `${secret}${'x'.repeat(1024 * 1024)}` } },
    { type: 'custom-title', sessionId, customTitle: 'Tail native title' },
  ], false);
  fs.mkdirSync(path.join(project, sessionId));
  fs.writeFileSync(path.join(project, sessionId, 'custom-title.json'), JSON.stringify({ customTitle: 'Reference conversation' }));
  writeHistory(project, oldSession, [{ type: 'custom-title', sessionId: oldSession, customTitle: 'Archived native title' }]);
  writeHistory(path.join(project, 'subagents'), randomUUID(), [{ type: 'custom-title', customTitle: 'Do not index subagent' }]);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir);
  const socketPath = (await mockPipe(t)).pipePath;
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid,
    sessionId, entrypoint, procStart: START, pidDomain: DOMAIN, messagingSocketPath: socketPath,
    cwd: fixture.cwd, name: 'Live reference conversation' }));
  // A live row is a verified process with a usable inbox key and a connected inbox (E08, DR04).
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex')}.key`),
    JSON.stringify({ peerToken: '3'.repeat(32), [process.platform === 'win32' ? 'procStartFt' : 'procStart']: START, pidDomain: DOMAIN }));
  const ownLedger = ledger(fixture, 'catalog-owner');
  message(ownLedger, { kind: 'codex', id: 'catalog-owner' }, { kind: 'claude', id: oldSession }, 'contact', 'Sent through bridge');
  const result = await listClaudeConversations({ projectsDir, registryDir, stateDir: fixture.stateDir, ownerThreadId: 'catalog-owner', probe: async () => ({ start: START }) });
  assert.equal(result.conversations.length, 2);
  const live = result.conversations.find(value => value.session_id === sessionId);
  assert.equal(live.title, 'Live reference conversation');
  assert.equal(live.live, true);
  assert.equal(live.entrypoint, entrypoint);
  assert.equal(live.cwd, fixture.cwd);
  const old = result.conversations.find(value => value.session_id === oldSession);
  assert.equal(old.title, 'Archived native title');
  assert.equal(old.live, false);
  assert.equal(old.entrypoint, undefined, 'historical metadata must not guess which Claude client ran the session');
  assert.equal(typeof old.last_contact_at, 'number');
  assert.doesNotMatch(JSON.stringify(result), /SECRET_NATIVE_TRANSCRIPT|Do not index subagent|Sent through bridge|senderPid|messagingSocketPath/);
});

test('tail title events and incomplete trailing records have safe fallback behavior', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const project = path.join(fixture.root, 'projects', 'project');
  writeHistory(project, sessionId, [{ type: 'user', sessionId, cwd: 'C:/project', message: { content: 'private first prompt' } },
    { type: 'assistant', sessionId, message: { content: 'x'.repeat(160000) } },
    { type: 'custom-title', sessionId, customTitle: 'Latest title' }], false);
  const first = await listClaudeConversations({ projectsDir: path.dirname(project), registryDir: path.join(fixture.root, 'absent'),
    stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  assert.equal(first.conversations[0].title, 'Latest title');
  fs.appendFileSync(path.join(project, `${sessionId}.jsonl`), '\n{"type":"custom-title","customTitle":"unfinished');
  const next = await listClaudeConversations({ projectsDir: path.dirname(project), registryDir: path.join(fixture.root, 'absent'),
    stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  assert.equal(next.conversations[0].title, 'Latest title');
  assert.doesNotMatch(JSON.stringify(next), /private first prompt|unfinished/);
});

test('corrupted title and unrelated delivery ledger do not hide valid catalog entries', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const project = path.join(fixture.root, 'projects', 'project');
  writeHistory(project, sessionId, [{ type: 'custom-title', customTitle: 'Safe event title' }]);
  fs.mkdirSync(path.join(project, sessionId));
  fs.writeFileSync(path.join(project, sessionId, 'custom-title.json'), '{corrupted private metadata');
  ledger(fixture, 'owner');
  const corrupted = path.join(fixture.stateDir, hash('corrupted-owner'));
  fs.mkdirSync(corrupted);
  fs.writeFileSync(path.join(corrupted, 'state.json'), '{corrupted private ledger');
  const result = await listClaudeConversations({ projectsDir: path.dirname(project), registryDir: path.join(fixture.root, 'absent'),
    stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  assert.equal(result.conversations[0].title, 'Safe event title');
  assert.ok(result.warnings.length >= 2);
  assert.doesNotMatch(JSON.stringify(result), /corrupted private/);
});

test('metadata tail preserves a title whose record begins exactly at the read boundary', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const project = path.join(fixture.root, 'projects', 'project');
  fs.mkdirSync(project, { recursive: true });
  const first = JSON.stringify({ type: 'user', sessionId, cwd: 'C:/project' }) + '\n';
  const head = first + ' '.repeat(65536 - Buffer.byteLength(first) - 1) + '\n';
  const title = JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Boundary title' }) + '\n';
  const tail = title + '\n'.repeat(65536 - Buffer.byteLength(title));
  fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), head + tail);
  const catalog = await listClaudeConversations({ projectsDir: path.dirname(project),
    registryDir: path.join(fixture.root, 'absent'), stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  assert.equal(catalog.conversations[0].title, 'Boundary title');
});

test('bridge history uses its bounded descriptor snapshot without an unbounded second read', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const outgoing = ledger(fixture, 'bounded-owner');
  message(outgoing, { kind: 'codex', id: 'bounded-owner' }, { kind: 'claude', id: sessionId }, 'bounded', 'Full saved message');
  const original = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    if (String(file).endsWith('state.json')) throw new Error('Unbounded ledger reader invoked');
    return original.call(this, file, ...args);
  };
  try {
    const result = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'bounded-owner', sessionId });
    assert.deepEqual(result.messages.map(item => item.id), ['bounded']);
  } finally { fs.readFileSync = original; }
});

test('symlinked project and delivery ledger directories are not followed', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const outside = path.join(fixture.root, 'outside');
  writeHistory(outside, sessionId, [{ type: 'custom-title', customTitle: 'Outside secret title' }]);
  const projectsDir = path.join(fixture.root, 'projects');
  fs.mkdirSync(projectsDir);
  fs.symlinkSync(outside, path.join(projectsDir, 'linked-project'), process.platform === 'win32' ? 'junction' : 'dir');
  const outgoing = ledger(fixture, 'different-owner');
  message(outgoing, { kind: 'codex', id: 'owner' }, { kind: 'claude', id: sessionId }, 'unsafe', 'Outside bridge content');
  fs.symlinkSync(outgoing.dir, path.join(fixture.stateDir, hash('owner')), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await listClaudeConversations({ projectsDir, registryDir: path.join(fixture.root, 'absent'),
    stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  assert.deepEqual(result.conversations, []);
  const conversation = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'owner', sessionId });
  assert.deepEqual(conversation.messages, []);
  assert.ok(conversation.warnings.length);
  assert.doesNotMatch(JSON.stringify(result), /Outside secret title|Outside bridge content/);
});

test('manual notice metadata joins only the exact route and fingerprint', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const outgoing = ledger(fixture, 'manual-owner');
  const saved = message(outgoing, { kind: 'codex', id: 'manual-owner' }, { kind: 'claude', id: sessionId }, 'manual-id', 'manual message', 'submitted', true);
  const directory = path.join(fixture.stateDir, 'manual', hash('manual-owner'));
  fs.mkdirSync(directory, { recursive: true });
  const record = { message_id: 'manual-id', session_id: sessionId, fingerprint: saved.fingerprint,
    manual: true, send_status: 'submitted', notice_status: 'submitted', notice_retryable: false, notice_attempted: true,
    sender_pid: process.pid, createdAt: saved.createdAt, updatedAt: saved.createdAt };
  const state = { schemaVersion: 1, owner_thread_id: 'manual-owner', records: { [hash(JSON.stringify([sessionId, 'manual-id']))]: record } };
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(state));
  const result = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'manual-owner', sessionId });
  assert.equal(result.messages[0].manual, true);
  assert.equal(result.messages[0].notice_status, 'submitted');
  assert.equal(result.messages[0].notice_retryable, false);
  record.session_id = randomUUID();
  state.records = { [hash(JSON.stringify([record.session_id, 'manual-id']))]: record };
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(state));
  const unrelated = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'manual-owner', sessionId });
  assert.equal(unrelated.messages[0].manual, true, 'primary manual origin remains authoritative');
  assert.equal(unrelated.messages[0].notice_status, undefined, 'another recipient cannot supply a notice');
  record.session_id = sessionId;
  state.records = { [hash(JSON.stringify([record.session_id, 'manual-id']))]: record };
  record.fingerprint = 'f'.repeat(64);
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(state));
  const changed = await getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'manual-owner', sessionId });
  assert.equal(changed.messages[0].notice_status, undefined);
});

test('history rejects missing owners, unsafe session IDs and cancellation before filesystem work', async t => {
  const fixture = await nativeFixture(t);
  await assert.rejects(getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: '', sessionId: randomUUID() }), /verified owning/);
  await assert.rejects(getBridgeConversation({ stateDir: fixture.stateDir, ownerThreadId: 'owner', sessionId: '../other' }), /session UUID/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(listClaudeConversations({ projectsDir: fixture.root, stateDir: fixture.stateDir,
    ownerThreadId: 'owner', signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(listBridgeContacts({ stateDir: fixture.stateDir, ownerThreadId: 'owner', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test('Claude catalog rejects a projects root replaced by a junction after its initial identity check', async t => {
  const fixture = await nativeFixture(t);
  const projectsDir = path.join(fixture.root, 'projects');
  const outside = path.join(fixture.root, 'outside-projects');
  fs.mkdirSync(projectsDir);
  writeHistory(path.join(outside, 'project'), randomUUID(), [{ type: 'custom-title', customTitle: 'Outside root title' }]);
  const originalOpen = fsPromises.opendir;
  let changed = false;
  fsPromises.opendir = async (directory, ...args) => {
    if (directory === projectsDir && !changed) {
      changed = true;
      fs.renameSync(projectsDir, path.join(fixture.root, 'original-projects'));
      fs.symlinkSync(outside, projectsDir, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return originalOpen(directory, ...args);
  };
  let result;
  try {
    result = await listClaudeConversations({ projectsDir, registryDir: path.join(fixture.root, 'absent'),
      stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  } finally { fsPromises.opendir = originalOpen; }
  assert.equal(changed, true);
  assert.deepEqual(result.conversations, []);
  assert.ok(result.warnings.length);
  assert.doesNotMatch(JSON.stringify(result), /Outside root title/);
});

test('Claude catalog rejects a project directory replaced by either a junction or another regular directory', async t => {
  for (const replacement of ['junction', 'directory']) {
    await t.test(replacement, async sub => {
      const fixture = await nativeFixture(sub);
      const sessionId = randomUUID();
      const projectsDir = path.join(fixture.root, 'projects');
      const project = path.join(projectsDir, 'one');
      const outside = path.join(fixture.root, 'outside-project');
      writeHistory(project, sessionId, [{ type: 'custom-title', customTitle: 'Original project title' }]);
      writeHistory(outside, sessionId, [{ type: 'custom-title', customTitle: 'Replacement private title' }]);
      const originalOpen = fsPromises.opendir;
      let changed = false;
      fsPromises.opendir = async (directory, ...args) => {
        if (directory === project && !changed) {
          changed = true;
          fs.renameSync(project, path.join(fixture.root, 'original-project'));
          if (replacement === 'junction') fs.symlinkSync(outside, project, process.platform === 'win32' ? 'junction' : 'dir');
          else fs.renameSync(outside, project);
        }
        return originalOpen(directory, ...args);
      };
      let result;
      try {
        result = await listClaudeConversations({ projectsDir, registryDir: path.join(fixture.root, 'absent'),
          stateDir: fixture.stateDir, ownerThreadId: 'owner' });
      } finally { fsPromises.opendir = originalOpen; }
      assert.equal(changed, true);
      assert.deepEqual(result.conversations, []);
      assert.ok(result.warnings.length);
      assert.doesNotMatch(JSON.stringify(result), /Original project title|Replacement private title/);
    });
  }
});

test('final Claude catalog validation discards native snapshots if their root changes after metadata was read', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const projectsDir = path.join(fixture.root, 'projects');
  const outside = path.join(fixture.root, 'outside-projects');
  writeHistory(path.join(projectsDir, 'project'), sessionId, [{ type: 'custom-title', customTitle: 'Earlier native snapshot' }]);
  writeHistory(path.join(outside, 'project'), sessionId, [{ type: 'custom-title', customTitle: 'Outside later title' }]);
  ledger(fixture, 'owner');
  const originalRead = fsPromises.readdir;
  let changed = false;
  fsPromises.readdir = async (directory, ...args) => {
    if (directory === fixture.stateDir && !changed) {
      changed = true;
      fs.renameSync(projectsDir, path.join(fixture.root, 'original-projects'));
      fs.symlinkSync(outside, projectsDir, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return originalRead(directory, ...args);
  };
  let result;
  try {
    result = await listClaudeConversations({ projectsDir, registryDir: path.join(fixture.root, 'absent'),
      stateDir: fixture.stateDir, ownerThreadId: 'owner' });
  } finally { fsPromises.readdir = originalRead; }
  assert.equal(changed, true);
  assert.deepEqual(result.conversations, []);
  assert.ok(result.warnings.some(warning => /directory changed/.test(warning)));
  assert.doesNotMatch(JSON.stringify(result), /Earlier native snapshot|Outside later title/);
});

test('ST02/EC07: an invalid matching row retains the paging interval until repair; a bad cursor names its repair',async t=>{
  const f=await nativeFixture(t),id=randomUUID(),own=ledger(f,'reader'),from={kind:'codex',id:'reader'},to={kind:'claude',id};
  for(const key of ['a','b','c'])message(own,from,to,key,key);
  const page=opts=>getBridgeConversation({stateDir:f.stateDir,ownerThreadId:'reader',sessionId:id,limit:1,...opts});
  const first=await page({});const state=JSON.parse(fs.readFileSync(own.stateFile));const row=Object.values(state.messages).find(r=>r.id==='b');row.message=null;fs.writeFileSync(own.stateFile,JSON.stringify(state));
  const bad=await page({cursor:first.next_cursor});assert.equal(bad.incomplete,true);assert.equal(bad.next_cursor,first.next_cursor);row.message='b';fs.writeFileSync(own.stateFile,JSON.stringify(state));
  assert.deepEqual((await page({cursor:first.next_cursor})).messages.map(r=>r.id),['b']);await assert.rejects(page({cursor:'a'}),e=>e.reason==='invalid_argument' && /Restart without cursor/i.test(e.message));
});

test('R3D01: a continuation that finds the state root missing keeps its exact cursor; fresh state stays empty',async t=>{
  const f=await nativeFixture(t),id=randomUUID(),own=ledger(f,'reader'),from={kind:'codex',id:'reader'},to={kind:'claude',id};
  for(const key of ['a','b'])message(own,from,to,key,key);
  const page=opts=>getBridgeConversation({stateDir:f.stateDir,ownerThreadId:'reader',sessionId:id,limit:1,...opts});
  const first=await page({}),aside=path.join(path.dirname(f.stateDir),'state-aside');fs.renameSync(f.stateDir,aside);
  const missing=await page({cursor:first.next_cursor});
  assert.equal(missing.incomplete,true);assert.equal(missing.next_cursor,first.next_cursor);assert.equal(missing.has_more,true);assert.deepEqual(missing.messages,[]);
  assert.match(missing.warnings.join(' '),/state directory is missing/);
  const fresh=await page({});assert.deepEqual([fresh.messages,fresh.next_cursor,fresh.has_more,fresh.incomplete,fresh.warnings],[[],null,false,undefined,[]]);
  fs.renameSync(aside,f.stateDir);
  fs.renameSync(own.stateFile,aside);
  const legacy=JSON.parse(Buffer.from(first.next_cursor,'base64url'));
  delete legacy.unread;
  for(const cursor of [first.next_cursor,Buffer.from(JSON.stringify(legacy)).toString('base64url')]){
    const gap=await page({cursor});
    assert.deepEqual([gap.incomplete,gap.next_cursor,gap.has_more,gap.messages],[true,cursor,true,[]]);
    assert.match(gap.warnings.join(' '),/delivery ledger/i);
  }
  fs.renameSync(aside,own.stateFile);
  assert.deepEqual((await page({cursor:first.next_cursor})).messages.map(r=>r.id),['a']);
});

test('R3D02: a damaged key whose intact local route body names the selected pair keeps the interval; unassignable damage only warns',async t=>{
  const f=await nativeFixture(t),id=randomUUID(),own=ledger(f,'reader'),from={kind:'codex',id:'reader'},to={kind:'claude',id};
  for(const key of ['a','b','c','d'])message(own,from,to,key,key);
  message(own,from,{kind:'claude',id:randomUUID()},'elsewhere','elsewhere');
  const page=opts=>getBridgeConversation({stateDir:f.stateDir,ownerThreadId:'reader',sessionId:id,limit:2,...opts});
  const first=await page({});assert.deepEqual(first.messages.map(r=>r.id),['c','d']);
  const state=JSON.parse(fs.readFileSync(own.stateFile)),rekey=(id,edit)=>{const key=Object.keys(state.messages).find(k=>state.messages[k].id===id);const row=state.messages[key];delete state.messages[key];state.messages[edit(key)]=row;return key;};
  const original=rekey('b',key=>key.replace(/^route:./,'route:'));rekey('elsewhere',key=>key.replace(/^route:./,'route:'));
  state.messages.legacy={id:'legacy',direction:'to_claude',message:'legacy',createdAt:1,status:'submitted'};fs.writeFileSync(own.stateFile,JSON.stringify(state));
  const bad=await page({cursor:first.next_cursor});
  assert.equal(bad.incomplete,true);assert.equal(bad.next_cursor,first.next_cursor);assert.deepEqual(bad.messages,[]);assert.match(bad.warnings.join(' '),/invalid or duplicate/);
  rekey('b',()=>original);fs.writeFileSync(own.stateFile,JSON.stringify(state));
  const repaired=await page({cursor:first.next_cursor});assert.deepEqual(repaired.messages.map(r=>r.id),['a','b']);assert.equal(repaired.incomplete,undefined);
  assert.match(repaired.warnings.join(' '),/invalid or duplicate/);assert.doesNotMatch(JSON.stringify(repaired),/elsewhere|legacy/);
});

test('CA03: the unchanged first page and v1 continuation use civil order, independently of the opt-in v2 order',async t=>{
  const f=await nativeFixture(t),id=randomUUID(),own=ledger(f,'reader'),from={kind:'codex',id:'reader'},to={kind:'claude',id};
  for(const key of ['a','b','c','d'])message(own,from,to,key,key);
  const state=JSON.parse(fs.readFileSync(own.stateFile));for(const row of Object.values(state.messages)){row.createdAt={a:50,b:100,c:200,d:300}[row.id];row.orderAt=row.id==='b'?400:row.createdAt;}fs.writeFileSync(own.stateFile,JSON.stringify(state));
  const page=opts=>getBridgeConversation({stateDir:f.stateDir,ownerThreadId:'reader',sessionId:id,limit:1,...opts});
  const legacy=await page({}),commit=await page({historyOrder:'commit'});assert.equal(legacy.messages[0].id,'d');assert.equal(commit.messages[0].id,'b');
  assert.equal(JSON.parse(Buffer.from(legacy.next_cursor,'base64url')).v,1);assert.equal(JSON.parse(Buffer.from(commit.next_cursor,'base64url')).v,2);
  assert.deepEqual((await page({cursor:legacy.next_cursor,historyOrder:'commit',limit:5})).messages.map(r=>r.id),['a','b','c']);
  assert.deepEqual((await page({cursor:commit.next_cursor,limit:5})).messages.map(r=>r.id),['a','c','d']);
});

test('R9 [C6 P2-4]: root directory change or access loss mid-project-scan aborts scanNative immediately with only a root warning', async t => {
  // 1. Root directory replaced/removed during project scan aborts immediately without looping remaining projects or emitting project warning.
  {
    const fixture = await nativeFixture(t);
    const projectsDir = path.join(fixture.root, 'projects-r9-root-gone');
    const outsideDir = path.join(fixture.root, 'outside-r9-root');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    for (let i = 0; i < 12; i++) {
      writeHistory(path.join(projectsDir, `proj-${String(i).padStart(2, '0')}`), randomUUID(), [
        { type: 'custom-title', customTitle: `Title ${i}`, cwd: fixture.cwd },
      ]);
    }

    let rootSwapped = false;
    const openedProjects = [];
    const origOpendir = fsPromises.opendir;
    const mock = t.mock.method(fsPromises, 'opendir', async (directory, ...args) => {
      if (directory !== projectsDir) {
        openedProjects.push(path.basename(directory));
        if (!rootSwapped) {
          rootSwapped = true;
          fs.renameSync(projectsDir, path.join(fixture.root, 'original-r9-root'));
          fs.symlinkSync(outsideDir, projectsDir, process.platform === 'win32' ? 'junction' : 'dir');
        }
      }
      return origOpendir.call(fsPromises, directory, ...args);
    });
    try {
      const result = await listClaudeConversations({
        projectsDir,
        registryDir: path.join(fixture.root, 'absent'),
        stateDir: fixture.stateDir,
        ownerThreadId: 'owner-r9-root',
        exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
      });
      assert.equal(rootSwapped, true);
      assert.deepEqual(result.conversations, []);
      assert.ok(result.warnings.includes('The Claude project metadata directory changed during the read; native metadata was skipped. Refresh to retry.'));
      assert.equal(
        result.warnings.some(w => /Some Claude project metadata directories/.test(w)),
        false,
        `changed root must not emit spurious project warning; got ${JSON.stringify(result.warnings)}`,
      );
      assert.ok(openedProjects.length <= 4, `scanNative must abort after first window instead of looping remaining projects, opened ${openedProjects.length}`);
    } finally {
      mock.mock.restore();
    }
  }

  // 2. Root directory becoming unreadable (EACCES) mid-project-scan also aborts immediately with only a root warning.
  {
    const fixture = await nativeFixture(t);
    const projectsDir = path.join(fixture.root, 'projects-r9-root-eacces');
    fs.mkdirSync(projectsDir, { recursive: true });
    for (let i = 0; i < 12; i++) {
      writeHistory(path.join(projectsDir, `proj-${String(i).padStart(2, '0')}`), randomUUID(), [
        { type: 'custom-title', customTitle: `Title ${i}`, cwd: fixture.cwd },
      ]);
    }

    let rootDenied = false;
    const openedProjects = [];
    const origOpendir = fsPromises.opendir;
    const origLstat = fsPromises.lstat;
    const opendirMock = t.mock.method(fsPromises, 'opendir', async (directory, ...args) => {
      if (directory !== projectsDir) {
        openedProjects.push(path.basename(directory));
        rootDenied = true;
      }
      return origOpendir.call(fsPromises, directory, ...args);
    });
    const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...args) => {
      if (rootDenied && String(target) === projectsDir) {
        throw Object.assign(new Error('root access denied'), { code: 'EACCES' });
      }
      return origLstat.call(fsPromises, target, ...args);
    });
    try {
      const result = await listClaudeConversations({
        projectsDir,
        registryDir: path.join(fixture.root, 'absent'),
        stateDir: fixture.stateDir,
        ownerThreadId: 'owner-r9-eacces',
        exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
      });
      assert.equal(rootDenied, true);
      assert.deepEqual(result.conversations, []);
      assert.ok(result.warnings.includes('The Claude project metadata directory could not be verified; native metadata was skipped. Check read access, then retry.'));
      assert.equal(
        result.warnings.some(w => /Some Claude project metadata directories/.test(w)),
        false,
        `unreadable root must not emit spurious project warning; got ${JSON.stringify(result.warnings)}`,
      );
      assert.ok(openedProjects.length <= 4, `scanNative must abort on unreadable root, opened ${openedProjects.length}`);
    } finally {
      lstatMock.mock.restore();
      opendirMock.mock.restore();
    }
  }
});
