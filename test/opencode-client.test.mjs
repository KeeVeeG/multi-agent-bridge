import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { remainingMs, startCall } from '../lib/call-time.mjs';
import { currentTraceId, hashRef, readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import {
  deterministicPromptId,
  getOpenCodeSession,
  listOpenCodeSessions,
  OPENCODE_REGISTRATION_ISSUES_WARNING,
  sendOpenCodePrompt,
} from '../lib/providers/opencode/client.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';
import { listPanelCatalog } from '../lib/providers/opencode/index.mjs';
import { nativeFixture } from './native-helpers.mjs';

async function startOpenCodeStub(t, handler) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = rawBody ? JSON.parse(rawBody) : null; } catch { json = null; }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: json, rawBody });
      handler(req, res, json);
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function makePrivateTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function win32StateDirShim(realDir) {
  const virtualDir = 'C:\\opencode-state';
  const realRoot = fs.realpathSync(realDir);
  const toReal = target => {
    const norm = path.win32.normalize(target);
    if (norm === virtualDir) return realDir;
    if (norm.startsWith(`${virtualDir}\\`)) {
      return path.join(realDir, ...norm.slice(virtualDir.length + 1).split('\\'));
    }
    return target;
  };
  const toVirtual = resolved => {
    if (resolved === realRoot) return virtualDir;
    if (resolved.startsWith(`${realRoot}${path.sep}`)) {
      return path.win32.join(virtualDir, resolved.slice(realRoot.length + 1).split(path.sep).join('\\'));
    }
    return resolved;
  };
  return {
    stateDir: virtualDir,
    fsImpl: {
      lstatSync: (p, ...args) => fs.lstatSync(toReal(p), ...args),
      readdirSync: (p, ...args) => fs.readdirSync(toReal(p), ...args),
      realpathSync: (p, ...args) => toVirtual(fs.realpathSync(toReal(p), ...args)),
      openSync: (p, ...args) => fs.openSync(toReal(p), ...args),
      fstatSync: (...args) => fs.fstatSync(...args),
      readSync: (...args) => fs.readSync(...args),
      closeSync: (...args) => fs.closeSync(...args),
    },
  };
}

test('listOpenCodeSessions sends exact v2 query, filters subagents/archived/invalid IDs, merges active status, and normalizes timestamps & cursors', async t => {
  const password = 'LIST_PASSWORD_1';
  const expectedAuth = basicAuthHeader('opencode', password);
  const stub = await startOpenCodeStub(t, (req, res) => {
    assert.equal(req.headers.authorization, expectedAuth);
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 100 }));
      return;
    }
    if (req.url.startsWith('/api/session/active')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { ses_run_1: { type: 'running' } } }));
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      assert.equal(parsed.searchParams.get('parentID'), 'null');
      assert.equal(parsed.searchParams.get('archived'), 'false');
      assert.equal(parsed.searchParams.get('order'), 'desc');
      assert.equal(parsed.searchParams.get('limit'), '5');
      if (parsed.searchParams.get('cursor') === 'page_2_cur') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ id: 'ses_page_2', title: 'Page 2 Session', location: { directory: '/repo/p2' }, projectID: 'p2', time: { updated: '2026-12-09T12:00:00.000Z' } }],
          cursor: { next: null },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'ses_run_1', title: 'Line 1\nLine 2\tTitle', location: { directory: 'C:/work/app' }, projectID: 'proj-a', time: { updated: 1765274400000 } },
          { id: 'ses_idle_2', title: 'Idle Chat', location: { directory: 'C:/work/lib' }, projectID: 'proj-b', time: { updated: '2026-12-09T09:00:00Z' } },
          { id: 'ses_child_3', parentID: 'ses_run_1', title: 'Subagent must be filtered' },
          { id: 'ses_archived_4', title: 'Archived must be filtered', time: { archived: 1765270000000 } },
          { id: 'not_a_ses_id', title: 'Invalid ID must be filtered' },
          { id: 'ses_bad/slash', title: 'Slash ID must be filtered' },
        ],
        cursor: { next: 'page_2_cur' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url, password };
  const page1 = await listOpenCodeSessions({ limit: 5, opencode });
  assert.ok(page1.nextCursor);
  assert.deepEqual(page1.warnings, []);
  assert.deepEqual(page1.conversations, [
    {
      id: 'ses_run_1',
      title: 'Line 1 Line 2 Title',
      status: 'running',
      cwd: 'C:/work/app',
      project_id: 'proj-a',
      updated_at: '2025-12-09T10:00:00.000Z',
    },
    {
      id: 'ses_idle_2',
      title: 'Idle Chat',
      status: 'idle',
      cwd: 'C:/work/lib',
      project_id: 'proj-b',
      updated_at: '2026-12-09T09:00:00.000Z',
    },
  ]);

  const page2 = await listOpenCodeSessions({ limit: 5, cursor: page1.nextCursor, opencode });
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(page2.conversations.map(c => c.id), ['ses_page_2']);
});

test('OpenCode panel paginates channels separately and never forwards a stale cursor', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-pages-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const primary = path.join(stateDir, 'service.json');
  const register = (file, port) => fs.writeFileSync(file, JSON.stringify({
    url: 'http://127.0.0.1:' + port, pid: process.pid, password: 'oc-secret',
  }));
  register(primary, 4111);
  register(path.join(stateDir, 'service-beta.json'), 4112);
  const requests = [];
  const opencode = {
    stateDir,
    fetch: async url => {
      const { port, pathname, searchParams } = new URL(url);
      if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
      if (pathname === '/api/session/active') return Response.json({});
      const cursor = searchParams.get('cursor');
      requests.push([port, cursor]);
      return Response.json({ data: [{ id: 'ses_' + port }], cursor: { next: port === '4111' && !cursor ? 'opaque' : null } });
    },
  };
  const page = cursor => listPanelCatalog({ config: { env: {}, opencode }, cursor });
  const first = await page();
  assert.ok(first.next_cursor);
  assert.doesNotMatch(first.next_cursor, /opaque|oc-secret|127\.0\.0\.1/);
  const second = await page(first.next_cursor);
  assert.ok(second.next_cursor);
  const third = await page(second.next_cursor);
  assert.equal(third.next_cursor, null);
  assert.deepEqual(requests.splice(0), [['4111', null], ['4111', 'opaque'], ['4112', null]]);
  register(primary, 4113);
  await assert.rejects(page(first.next_cursor), { reason: 'invalid_argument' });
  fs.unlinkSync(primary);
  await assert.rejects(page(first.next_cursor), { reason: 'invalid_argument' });
  await assert.rejects(page('opaque'), { reason: 'invalid_argument' });
  assert.deepEqual(requests, []);
});

test('OpenCode listing applies the requested limit after filtering even when the service overreturns', async () => {
  const data = [{ id: 'ses_child', parentID: 'ses_main' }, { id: 'ses_main' }, { id: 'ses_extra' }];
  const opencode = {
    url: 'http://127.0.0.1:4096',
    fetch: async url => Response.json(url.endsWith('/api/info') ? { version: '2.6.0', pid: 123 }
      : url.endsWith('/active') ? { data: {} } : { data }),
  };
  const result = await listOpenCodeSessions({ env: {}, limit: 1, opencode });
  assert.deepEqual(result.conversations.map(row => row.id), ['ses_main']);
});

test('getOpenCodeSession identifies root, child/subagent, archived, 404, and 401/403 responses', async t => {
  const password = 'GET_PASSWORD_2';
  const sessions = new Map([
    ['ses_main_1', { id: 'ses_main_1', title: 'Main', location: { directory: '/w' }, projectID: 'p', time: { updated: 1765274400000 } }],
    ['ses_sub_2', { id: 'ses_sub_2', parentID: 'ses_main_1', title: 'Child', time: { updated: 1765274400000 } }],
    ['ses_arch_3', { id: 'ses_arch_3', title: 'Archived', time: { updated: 1765274400000, archived: 1765274500000 } }],
  ]);
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 200 }));
      return;
    }
    if (req.headers.authorization !== basicAuthHeader('opencode', password)) {
      res.writeHead(401); res.end(); return;
    }
    const id = decodeURIComponent(req.url.slice('/api/session/'.length));
    const found = sessions.get(id);
    if (!found) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: found }));
  });

  const opencode = { url: stub.url, password };
  const main = await getOpenCodeSession({ sessionId: 'ses_main_1', opencode });
  assert.equal(main.isChild, false);
  assert.equal(main.isArchived, false);
  assert.equal(main.session.id, 'ses_main_1');

  const child = await getOpenCodeSession({ sessionId: 'ses_sub_2', opencode });
  assert.equal(child.isChild, true);
  assert.equal(child.isArchived, false);

  const archived = await getOpenCodeSession({ sessionId: 'ses_arch_3', opencode });
  assert.equal(archived.isChild, false);
  assert.equal(archived.isArchived, true);

  await assert.rejects(
    getOpenCodeSession({ sessionId: 'ses_missing_99', opencode }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    getOpenCodeSession({ sessionId: 'ses_main_1', opencode: { url: stub.url, password: 'WRONG' } }),
    err => err.reason === 'route_unverified',
  );
  await assert.rejects(
    getOpenCodeSession({ sessionId: 'bad-id', opencode }),
    err => err.reason === 'invalid_argument',
  );
});

test('OpenCode only acknowledges the submitted prompt in its target session', async () => {
  const sessionId = 'ses_target';
  const send = patch => sendOpenCodePrompt({
    env: {}, sessionId, messageId: 'message', text: 'test',
    opencode: {
      url: 'http://127.0.0.1:4096',
      fetch: async (url, { body }) => Response.json(url.endsWith('/api/info')
        ? { version: '2.6.0', pid: 123 }
        : { data: { id: JSON.parse(body).id, sessionID: sessionId, ...patch } }),
    },
  });
  for (const patch of [{ id: 'msg_another' }, { sessionID: 'ses_other' }]) {
    await assert.rejects(send(patch), error =>
      error.reason === 'delivery_unconfirmed' && error.deliveryUnknown === true);
  }
  assert.equal((await send({})).queue_id, deterministicPromptId('message'));
});

test('sendOpenCodePrompt queues idempotently with deterministic msg_bridge_* ID and classifies all error modes safely', async t => {
  const idA = deterministicPromptId('msg_1', { fromKind: 'claude', fromId: 'cl-1' });
  const idB = deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' });
  const idC = deterministicPromptId('msg1', { fromKind: 'claude', fromId: 'cl-1' });
  assert.match(idA, /^msg_bridge_[0-9a-f]{32}$/);
  assert.match(idB, /^msg_bridge_[0-9a-f]{32}$/);
  assert.match(idC, /^msg_bridge_[0-9a-f]{32}$/);
  assert.equal(new Set([idA, idB, idC]).size, 3, 'msg_1, msg-1, and msg1 from same sender must produce 3 distinct IDs');

  const idCodex = deterministicPromptId('msg-1', { fromKind: 'codex', fromId: 'cx-1' });
  assert.notEqual(idB, idCodex, 'Claude msg-1 and Codex msg-1 must produce distinct prompt IDs');
  assert.equal(
    deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' }),
    idB,
    'exact retry with same sender + messageId must produce identical prompt ID',
  );

  const password = 'SEND_PASSWORD_3';
  let promptMode = 'ok';
  const promptCalls = [];

  const stub = await startOpenCodeStub(t, (req, res, body) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 300 }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_target_1/prompt') {
      promptCalls.push(body);
      if (promptMode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: body.id } }));
        return;
      }
      if (promptMode === '404') { res.writeHead(404); res.end(); return; }
      if (promptMode === '409_archived') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_archived', message: 'Session is archived' } }));
        return;
      }
      if (promptMode === '409_conflict') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'message_conflict', message: 'Message ID already exists with different text' } }));
        return;
      }
      if (promptMode === '400') { res.writeHead(400); res.end(); return; }
      if (promptMode === '401') { res.writeHead(401); res.end(); return; }
      if (promptMode === '500') { res.writeHead(500); res.end(); return; }
      if (promptMode === 'disconnect') { req.socket.destroy(); return; }
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url, password };
  const metadata = { bridge_source: 'multi-agent-bridge', bridge_message_id: 'msg-1', bridge_from_app: 'claude', bridge_from_id: 'cl-1' };

  // Success -> { status: 'queued', queue_id, acknowledged: true }
  const expectedPromptId = deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' });
  const sent = await sendOpenCodePrompt({
    sessionId: 'ses_target_1',
    messageId: 'msg-1',
    fromKind: 'claude',
    fromId: 'cl-1',
    text: 'Hello OpenCode!',
    metadata,
    opencode,
  });
  assert.deepEqual(sent, { status: 'queued', queue_id: expectedPromptId, acknowledged: true });
  assert.deepEqual(promptCalls[0], {
    id: expectedPromptId,
    text: 'Hello OpenCode!',
    delivery: 'queue',
    resume: true,
    metadata,
  });

  // Pre-cancelled call never dispatches POST /prompt and does not set deliveryUnknown
  const preCancelled = new AbortController();
  preCancelled.abort();
  const countBefore = promptCalls.length;
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'msg-cancel', text: 'Never sent', signal: preCancelled.signal, opencode }),
    err => err.name === 'AbortError' && err.deliveryUnknown !== true,
  );
  assert.equal(promptCalls.length, countBefore);

  // Definite non-delivery HTTP statuses (deliveryUnknown !== true)
  for (const [mode, expectedReason] of [
    ['404', 'target_unavailable'],
    ['409_archived', 'target_unavailable'],
    ['409_conflict', 'id_conflict'],
    ['400', 'invalid_argument'],
    ['401', 'route_unverified'],
  ]) {
    promptMode = mode;
    await assert.rejects(
      sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: `msg-${mode}`, text: 'Test', opencode }),
      err => err.reason === expectedReason && err.deliveryUnknown !== true,
      `mode ${mode}`,
    );
  }

  // Post-dispatch 5xx and transport drop -> deliveryUnknown: true (delivery_unconfirmed)
  for (const mode of ['500', 'disconnect']) {
    promptMode = mode;
    await assert.rejects(
      sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: `msg-${mode}`, text: 'Uncertain', opencode }),
      err => err.deliveryUnknown === true && err.reason === 'delivery_unconfirmed',
      `mode ${mode}`,
    );
  }
});

test('security H2 & L10d: listOpenCodeSessions and sendOpenCodePrompt abort stalled 200 OK bodies promptly, reject invalid UTF-8, and fail closed on NODE_DEBUG_NATIVE', async t => {
  let listMode = 'stall';
  let promptMode = 'stall';
  let promptHits = 0;
  let onPromptHeadersFlushed = null;

  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 600 }));
      return;
    }
    if (req.url === '/api/session/active') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      if (listMode === 'stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        return;
      }
      if (listMode === 'bad_utf8') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
        return;
      }
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_target_1/prompt') {
      promptHits++;
      if (promptMode === 'stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        onPromptHeadersFlushed?.();
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url };

  // 1. listOpenCodeSessions aborts stalled body via timeoutMs and AbortSignal.
  const t0 = Date.now();
  await assert.rejects(
    listOpenCodeSessions({ opencode, timeoutMs: 120 }),
    err => err.reason === 'route_unverified',
  );
  assert.ok(Date.now() - t0 < 3000, 'stalled /api/session body must abort within timeoutMs');

  const acList = new AbortController();
  setTimeout(() => acList.abort(new Error('cancel-list')), 70);
  await assert.rejects(
    listOpenCodeSessions({ opencode, signal: acList.signal, timeoutMs: 10_000 }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );

  // 2. Invalid UTF-8 in /api/session fails cleanly with protocol_incompatible.
  listMode = 'bad_utf8';
  await assert.rejects(
    listOpenCodeSessions({ opencode, timeoutMs: 1000 }),
    err => err.reason === 'protocol_incompatible',
  );

  // 3. sendOpenCodePrompt aborts stalled 200 OK body via timeoutMs and AbortSignal (deliveryUnknown: true).
  const t1 = Date.now();
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'stall-1', text: 'Hi', opencode, timeoutMs: 120 }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );
  assert.ok(Date.now() - t1 < 3000, 'stalled POST /prompt body must abort within timeoutMs');

  const acSend = new AbortController();
  onPromptHeadersFlushed = () => {
    onPromptHeadersFlushed = null;
    setTimeout(() => acSend.abort(new Error('cancel-send')), 25);
  };
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'stall-2', text: 'Hi', opencode, signal: acSend.signal, timeoutMs: 10_000 }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true && err.name === 'AbortError',
  );

  // 4. NODE_DEBUG_NATIVE fails closed with access_denied and deliveryUnknown: false before dispatching POST.
  const beforeHits = promptHits;
  await assert.rejects(
    sendOpenCodePrompt({
      sessionId: 'ses_target_1',
      messageId: 'debug-blocked',
      text: 'Secret',
      env: { NODE_DEBUG_NATIVE: 'http' },
      opencode,
    }),
    err => err.reason === 'access_denied' && err.deliveryUnknown === false,
  );
  assert.equal(promptHits, beforeHits);
});

test('OpenCode localhost pins the verified address across GET, recheck and POST, including a refused redirect', async t => {
  const connections = [];
  const sessionId = 'ses_local';
  let redirect = false;
  t.mock.method(http, 'request', (options, respond) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = payload => {
      const connect = address => {
        connections.push([options.method, address]);
        const socket = { remoteAddress: address };
        req.emit('socket', socket);
        const response = options.path === '/api/info' ? { version: '2.6.0', pid: process.pid }
          : payload ? { id: JSON.parse(payload).id, sessionID: sessionId } : { id: sessionId };
        respond(Object.assign(Readable.from([JSON.stringify(response)]), {
          socket, complete: true, statusCode: payload && redirect ? 303 : 200,
        }));
      };
      if (options.host === 'localhost') options.lookup(options.host, {}, (_err, address) => connect(address));
      else connect(options.host);
    };
    return req;
  });
  let lookups = 0;
  const opencode = {
    url: 'http://localhost:4111',
    lookup(_host, _options, callback) {
      if (++lookups === 1) callback(null, '127.0.0.1', 4);
      else callback(null, '::1', 6);
    },
  };
  const { serviceIdentity } = await getOpenCodeSession({ env: {}, sessionId, opencode });
  const send = messageId => sendOpenCodePrompt({ env: {}, opencode, sessionId, messageId, text: 'test', expectedService: serviceIdentity });
  assert.equal((await send('msg_local')).acknowledged, true);
  redirect = true;
  await assert.rejects(send('msg_redirect'), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  assert.equal(lookups, 1);
  assert.deepEqual(connections, ['GET', 'GET', 'GET', 'POST', 'GET', 'POST'].map(method => [method, '127.0.0.1']));
});

test('OpenCode fetch redirect after admitting a POST leaves delivery unconfirmed', async () => {
  const calls = [];
  const opencode = {
    url: 'http://127.0.0.1:4111',
    fetch: async (_url, { method }) => {
      calls.push(method);
      return method === 'POST' ? new Response(null, { status: 303 }) : Response.json({ version: '2.6.0', pid: process.pid });
    },
  };
  await assert.rejects(sendOpenCodePrompt({
    env: {}, opencode, sessionId: 'ses_redirect', messageId: 'msg_redirect', text: 'test',
  }), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('OpenCode POST timeout before connection leaves the message safe to retry', async t => {
  const stub = await startOpenCodeStub(t, (_req, res) => {
    res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
  });
  const request = http.request;
  t.mock.method(http, 'request', (options, cb) => options.method === 'POST'
    ? Object.assign(new EventEmitter(), { end() {}, destroy() {} })
    : request(options, cb));
  const opencode = { url: stub.url };
  await assert.rejects(sendOpenCodePrompt({
    env: {}, opencode, sessionId: 'ses_pending', messageId: 'msg_pending', text: 'test', timeoutMs: 1500,
  }), error => error.reason === 'route_unavailable' && error.deliveryUnknown === false);
  assert.deepEqual(stub.requests.map(req => req.method), ['GET']);
});

test('Wave 1C: sendOpenCodePrompt classifies pre-connect ECONNREFUSED as route_unavailable (deliveryUnknown=false) and classifies 409/429 accurately', async t => {
  // 1. Pre-connect ECONNREFUSED between /api/info pre-check and POST /prompt must NOT burn message_id as delivery_unconfirmed!
  let restartServer;
  const restartSockets = new Set();
  restartServer = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }), () => {
        // Simulate OpenCode restarting immediately after /api/info responds, before POST /prompt connects.
        for (const s of restartSockets) s.destroy();
        restartServer.close();
      });
      return;
    }
    res.writeHead(500);
    res.end();
  });
  restartServer.on('connection', s => {
    restartSockets.add(s);
    s.on('error', () => {});
    s.once('close', () => restartSockets.delete(s));
  });
  await new Promise((resolve, reject) => {
    restartServer.once('error', reject);
    restartServer.listen(0, '127.0.0.1', () => { restartServer.off('error', reject); resolve(); });
  });
  const restartUrl = `http://127.0.0.1:${restartServer.address().port}`;
  t.after(async () => {
    for (const s of restartSockets) s.destroy();
    if (restartServer.listening) await new Promise(resolve => restartServer.close(resolve));
  });

  await assert.rejects(
    sendOpenCodePrompt({
      sessionId: 'ses_restart_1',
      messageId: 'msg-restart-1',
      text: 'Retryable after restart',
      opencode: { url: restartUrl },
    }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );

  // 2. HTTP 409 variants & HTTP 429 classification matrix
  let nextStatus = 409;
  let nextBody = {};
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_cls_1/prompt') {
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(typeof nextBody === 'string' ? nextBody : JSON.stringify(nextBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const opencode = { url: stub.url };

  const cases = [
    ['429_rate_limit', 429, { error: { message: 'Too many requests' } }, 'target_busy'],
    ['409_busy', 409, { error: { code: 'session_busy', message: 'Session is busy' } }, 'target_busy'],
    ['409_compacting', 409, { error: { code: 'session_compacting', message: 'Compacting context' } }, 'target_busy'],
    ['409_locked', 409, { error: { message: 'Session locked' } }, 'target_busy'],
    ['409_in_progress', 409, { error: { code: 'in_progress', message: 'Turn in-progress' } }, 'target_busy'],
    ['409_queue_full', 409, { error: { code: 'queue_full', message: 'Queue is full' } }, 'target_busy'],
    ['409_already_running', 409, { error: { message: 'Prompt already running' } }, 'target_busy'],
    ['409_rate_limit', 409, { error: { code: 'rate_limit', message: 'Rate limit hit' } }, 'target_busy'],
    ['409_worktree_missing', 409, { error: { code: 'worktree_missing', message: 'Session worktree not found' } }, 'target_unavailable'],
    ['409_dir_enoent', 409, { error: { message: 'ENOENT: no such file or directory' } }, 'target_unavailable'],
    ['409_workspace_deleted', 409, { error: { message: 'Workspace directory missing' } }, 'target_unavailable'],
    ['409_session_closed', 409, { error: { code: 'session_closed', message: 'Session ended' } }, 'target_unavailable'],
    ['409_id_conflict', 409, { error: { code: 'message_conflict', message: 'Conflicting message ID' } }, 'id_conflict'],
    ['409_workspace_id_conflict', 409, { error: { message: 'Message ID conflict in workspace' } }, 'id_conflict'],
    ['409_plain_conflict', 409, 'conflict', 'id_conflict'],
  ];

  for (const [label, status, body, expectedReason] of cases) {
    nextStatus = status;
    nextBody = body;
    await assert.rejects(
      sendOpenCodePrompt({ sessionId: 'ses_cls_1', messageId: `msg-${label}`, text: 'Test', opencode }),
      err => err.reason === expectedReason && err.deliveryUnknown === false,
      `${label} must map to ${expectedReason} with deliveryUnknown=false`,
    );
  }
});

test('Wave 2B: OpenCode diagnostic spans record http_req, service_discover, target_ref, conflict details, and leak zero secrets', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const secretPassword = 'OPENCODE_DIAG_SECRET_PASSWORD_99';
  const secretPrompt = 'OPENCODE_DIAG_SECRET_PROMPT_BODY_42';
  let mode = '409_busy';
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: mode === 'mismatch' ? '9.9.9' : '2.5.0', pid: process.pid }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_diag_1/prompt') {
      if (mode === '409_busy') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_busy', message: 'Busy' } }));
        return;
      }
      if (mode === '409_archived') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_archived', message: 'Archived' } }));
        return;
      }
      if (mode === '409_id') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'message_conflict', message: 'Conflict' } }));
        return;
      }
      if (mode === 'missing_queue_id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/other' });
        res.end();
        return;
      }
    }
    res.writeHead(404).end();
  });

  const opencode = { url: stub.url, password: secretPassword, version: '2.5.0', pid: process.pid };
  const expectedRef = hashRef('target', 'ses_diag_1');

  const cases = [
    ['409_busy', 'opencode_conflict_busy', 'target_busy'],
    ['409_archived', 'opencode_conflict_archived', 'target_unavailable'],
    ['409_id', 'opencode_conflict_id', 'id_conflict'],
    ['missing_queue_id', 'opencode_missing_queue_id', 'delivery_unconfirmed'],
  ];

  for (const [nextMode, expectedDetail, expectedReason] of cases) {
    mode = nextMode;
    let trace;
    await assert.rejects(
      runWithDiagContext({
        stateDir: fixture.stateDir,
        env: {},
        comp: 'service',
        op: 'send',
        app: 'opencode',
      }, () => {
        trace = currentTraceId();
        return sendOpenCodePrompt({
          sessionId: 'ses_diag_1',
          messageId: `msg-diag-${nextMode}`,
          text: secretPrompt,
          opencode,
        });
      }),
      err => err.reason === expectedReason,
    );
    const events = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 });
    const finish = events.find(e => e.phase === 'finish');
    const httpReq = events.find(e => e.comp === 'opencode' && e.phase === 'http_req' && e.wrote === true);
    assert.ok(finish && httpReq, `expected finish + http_req spans for ${nextMode}; got ${JSON.stringify(events)}`);
    assert.equal(finish.target_ref, expectedRef);
    assert.equal(finish.detail, expectedDetail);
    assert.equal(httpReq.transport, 'http');
  }

  // Redirect refusal -> opencode_redirect
  mode = 'redirect';
  let redirectTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', app: 'opencode' }, () => {
      redirectTrace = currentTraceId();
      return sendOpenCodePrompt({ sessionId: 'ses_diag_1', messageId: 'msg-redir', text: secretPrompt, opencode });
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );
  const redirEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: redirectTrace, limit: 50 });
  assert.ok(redirEvents.some(e => e.comp === 'opencode' && e.phase === 'http_req' && e.detail === 'opencode_redirect'));

  // Info version mismatch -> service_discover detail: opencode_info_mismatch
  mode = 'mismatch';
  let mismatchTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'opencode' }, () => {
      mismatchTrace = currentTraceId();
      return listOpenCodeSessions({ opencode });
    }),
    err => err.reason === 'route_unverified',
  );
  const mismatchEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: mismatchTrace, limit: 50 });
  assert.ok(mismatchEvents.some(e => e.comp === 'opencode' && e.phase === 'service_discover' && e.detail === 'opencode_info_mismatch'));

  // Missing service -> service_discover detail: opencode_service_missing
  let missingTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'opencode' }, () => {
      missingTrace = currentTraceId();
      return listOpenCodeSessions({ opencode: { stateDir: path.join(fixture.root, 'no-opencode') } });
    }),
    err => err.reason === 'route_unavailable',
  );
  const missingEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: missingTrace, limit: 50 });
  assert.ok(missingEvents.some(e => e.comp === 'opencode' && e.phase === 'service_discover' && e.detail === 'opencode_service_missing'));

  // Zero secret leaks on disk!
  const diagDir = path.join(fixture.stateDir, 'diagnostics');
  const rawDiag = fs.readdirSync(diagDir).map(n => fs.readFileSync(path.join(diagDir, n), 'utf8')).join('\n');
  for (const forbidden of [secretPassword, secretPrompt, stub.url, 'ses_diag_1']) {
    assert.equal(rawDiag.includes(forbidden), false, `OpenCode diagnostics must never leak ${forbidden}`);
  }
});

test('R2-C5#6: OpenCode client preserves consecutive spaces in cwd while still sanitizing control chars and collapsing title spaces', async t => {
  const spacedCwd = 'C:/Users/Alice/My  Spaced   Project';
  const entry = {
    id: 'ses_spaced_1',
    title: 'Multi   Space\nTitle',
    location: { directory: `${spacedCwd}\u0000` },
    projectID: 'proj-space',
    time: { updated: 1765274400000 },
  };
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
      return;
    }
    if (req.url === '/api/session/active') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [entry], cursor: { next: null } }));
      return;
    }
    if (req.url === '/api/session/ses_spaced_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: entry }));
      return;
    }
    res.writeHead(404).end();
  });

  const opencode = { url: stub.url };
  const listed = await listOpenCodeSessions({ opencode });
  assert.equal(listed.conversations[0].cwd, spacedCwd);
  assert.equal(listed.conversations[0].title, 'Multi Space Title');

  const fetched = await getOpenCodeSession({ sessionId: 'ses_spaced_1', opencode });
  assert.equal(fetched.session.cwd, spacedCwd);
  assert.equal(fetched.session.title, 'Multi Space Title');
});

test('R7#3: requestBounded preserves complete early 409/200 responses when large POST writes hit EPIPE/ECONNRESET, while truncated responses still fail', async t => {
  // 1. Real TCP/HTTP server replying early 409 target_busy + Connection: close as soon as POST headers arrive
  //    (graceful half-close so the 409 payload is not wiped by a Windows RST) against a large 2 MiB POST body.
  {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      let headers = '';
      const onData = chunk => {
        headers += chunk.toString('latin1');
        const headerEnd = headers.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        socket.off('data', onData);
        socket.resume();
        const requestLine = headers.slice(0, headers.indexOf('\r\n'));
        if (requestLine.startsWith('GET /api/info ')) {
          const body = JSON.stringify({ version: '2.5.0', pid: process.pid });
          socket.end(
            'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
            'Connection: close\r\n\r\n' +
            body,
          );
          return;
        }
        if (requestLine.startsWith('POST /api/session/ses_early_409/prompt ')) {
          const body = JSON.stringify({ error: { code: 'session_busy', message: 'Session is busy' } });
          socket.end(
            'HTTP/1.1 409 Conflict\r\n' +
            'Content-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
            'Connection: close\r\n\r\n' +
            body,
          );
          return;
        }
        socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      };
      socket.on('data', onData);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    });

    const largeText = 'x'.repeat(2 * 1024 * 1024);
    await assert.rejects(
      sendOpenCodePrompt({
        sessionId: 'ses_early_409',
        messageId: 'msg-early-409-real',
        text: largeText,
        opencode: { url: `http://127.0.0.1:${server.address().port}` },
      }),
      err => err.reason === 'target_busy' && err.deliveryUnknown === false,
      'early 409 + Connection: close against large POST must classify as target_busy, not delivery_unconfirmed',
    );
  }

  // 2. Deterministic EPIPE / ECONNRESET during active 409, active 200, EOF-delimited 409, and incomplete-end streams.
  {
    const sessionId = 'ses_early_epipe';
    let mode;
    const mock = t.mock.method(http, 'request', (options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = payload => {
        const socket = { remoteAddress: '127.0.0.1' };
        req.emit('socket', socket);
        if (options.path === '/api/info') {
          const infoBody = JSON.stringify({ version: '2.5.0', pid: process.pid });
          onResponse(Object.assign(Readable.from([infoBody]), {
            socket,
            complete: true,
            statusCode: 200,
            headers: { 'content-length': String(Buffer.byteLength(infoBody)) },
          }));
          return;
        }
        const body = mode.status === 200
          ? JSON.stringify({ data: { id: JSON.parse(payload).id, sessionID: sessionId } })
          : JSON.stringify({ error: { code: 'session_busy', message: 'Busy' } });
        const res = new EventEmitter();
        res.socket = socket;
        res.complete = false;
        res.destroy = () => {};
        res.statusCode = mode.status;
        res.headers = mode.headers ?? { 'content-length': String(Buffer.byteLength(body)) };
        onResponse(res);
        // Simulate write-side EPIPE / ECONNRESET arriving while response body is still being read.
        queueMicrotask(() => {
          if (mode.errCode) {
            req.emit('error', Object.assign(new Error(`write ${mode.errCode}`), { code: mode.errCode }));
          }
          queueMicrotask(() => {
            if (mode.truncated) {
              res.emit('data', Buffer.from('{"error":'));
              res.emit('close');
            } else if (mode.incompleteEnd) {
              res.emit('data', Buffer.from(body));
              res.complete = false;
              res.emit('end');
            } else {
              res.emit('data', Buffer.from(body));
              res.complete = true;
              res.emit('end');
            }
          });
        });
      };
      return req;
    });
    try {
      const opencode = { url: 'http://127.0.0.1:4199' };
      for (const errCode of ['EPIPE', 'ECONNRESET']) {
        mode = { status: 409, errCode, truncated: false };
        await assert.rejects(
          sendOpenCodePrompt({ sessionId, messageId: `msg-409-${errCode}`, text: 'hello', opencode }),
          err => err.reason === 'target_busy' && err.deliveryUnknown === false,
          `409 with explicit Content-Length and write ${errCode} must still read complete 409 body`,
        );

        mode = { status: 200, errCode, truncated: false };
        const ack = await sendOpenCodePrompt({ sessionId, messageId: `msg-200-${errCode}`, text: 'hello', opencode });
        assert.equal(ack.status, 'queued');
        assert.equal(ack.acknowledged, true);
      }

      // Explicit Transfer-Encoding: chunked also permits safe EPIPE/ECONNRESET deferral.
      mode = { status: 409, errCode: 'ECONNRESET', headers: { 'transfer-encoding': 'chunked' }, truncated: false };
      await assert.rejects(
        sendOpenCodePrompt({ sessionId, messageId: 'msg-409-chunked', text: 'hello', opencode }),
        err => err.reason === 'target_busy' && err.deliveryUnknown === false,
      );

      // Genuinely truncated 409 after ECONNRESET must still fail as delivery_unconfirmed.
      mode = { status: 409, errCode: 'ECONNRESET', truncated: true };
      await assert.rejects(
        sendOpenCodePrompt({ sessionId, messageId: 'msg-trunc-409', text: 'hello', opencode }),
        err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
      );

      // R8 [C6 P1-1]: EOF-delimited 409 (no Content-Length / Transfer-Encoding) must NEVER defer ECONNRESET/EPIPE.
      for (const errCode of ['EPIPE', 'ECONNRESET']) {
        mode = { status: 409, errCode, headers: {}, truncated: false };
        await assert.rejects(
          sendOpenCodePrompt({ sessionId, messageId: `msg-eof-409-${errCode}`, text: 'hello', opencode }),
          err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
          `EOF-delimited 409 with ${errCode} must fail closed as delivery_unconfirmed`,
        );
      }

      // R8 [C6 P1-1]: res.on('end') with res.complete === false must reject, never return truncated text.
      mode = { status: 409, errCode: null, incompleteEnd: true };
      await assert.rejects(
        sendOpenCodePrompt({ sessionId, messageId: 'msg-incomplete-end-409', text: 'hello', opencode }),
        err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
      );
    } finally {
      mock.mock.restore();
    }
  }

  // 3. R8 [C6 P1-1]: Real TCP socket simulating an EOF-delimited HTTP 409 (no Content-Length/Transfer-Encoding)
  //    followed by TCP RST (socket.resetAndDestroy) must reject as delivery_unconfirmed, never id_conflict/target_busy.
  {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      let headers = '';
      const onData = chunk => {
        headers += chunk.toString('latin1');
        if (!headers.includes('\r\n\r\n')) return;
        socket.off('data', onData);
        socket.resume();
        const requestLine = headers.slice(0, headers.indexOf('\r\n'));
        if (requestLine.startsWith('GET /api/info ')) {
          const body = JSON.stringify({ version: '2.5.0', pid: process.pid });
          socket.end(
            'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
            'Connection: close\r\n\r\n' +
            body,
          );
          return;
        }
        if (requestLine.startsWith('POST /api/session/ses_eof_rst/prompt ')) {
          // EOF-delimited HTTP 409 (intentionally omits Content-Length and Transfer-Encoding) + truncated body,
          // then abruptly reset with TCP RST once headers & partial body have reached the client.
          socket.write(
            'HTTP/1.1 409 Conflict\r\n' +
            'Content-Type: application/json\r\n' +
            'Connection: close\r\n\r\n' +
            '{"error":{"code":"session_',
            () => {
              setTimeout(() => {
                if (!socket.destroyed) socket.resetAndDestroy();
              }, 25);
            },
          );
          return;
        }
        socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      };
      socket.on('data', onData);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    });

    const url = `http://127.0.0.1:${server.address().port}`;
    for (const [label, text] of [['small_post', 'hello'], ['large_post', 'y'.repeat(512 * 1024)]]) {
      await assert.rejects(
        sendOpenCodePrompt({
          sessionId: 'ses_eof_rst',
          messageId: `msg-eof-rst-${label}`,
          text,
          opencode: { url },
        }),
        err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
        `${label}: EOF-delimited HTTP 409 + TCP RST must fail closed as delivery_unconfirmed`,
      );
    }
  }
});

test('R8 [C6 P2-2]: mid-pagination MULTI_AGENT_BRIDGE_OPENCODE_URL restart converts serviceChanged into stale invalid_argument cursor', async t => {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r8-page-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));

  let info = { version: '2.6.0', pid: 41001 };
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(info));
      return;
    }
    if (req.url === '/api/session/active') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [{ id: 'ses_page1_item', title: 'Page 1' }],
        cursor: { next: 'upstream_page_2' },
      }));
      return;
    }
    if (req.url === '/api/session/ses_page1_item') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'ses_page1_item', title: 'Page 1' } }));
      return;
    }
    res.writeHead(404).end();
  });

  const env = {
    MULTI_AGENT_BRIDGE_OPENCODE_URL: stub.url,
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    LOCALAPPDATA: emptyHome,
    XDG_STATE_HOME: emptyHome,
    XDG_DATA_HOME: emptyHome,
  };

  const page1 = await listOpenCodeSessions({ env, homeDir: emptyHome, fallbackToOsHome: false });
  assert.ok(page1.nextCursor);
  const { serviceIdentity } = await getOpenCodeSession({
    sessionId: 'ses_page1_item', env, homeDir: emptyHome, fallbackToOsHome: false,
  });

  // Simulate OpenCode restarting on the same MULTI_AGENT_BRIDGE_OPENCODE_URL with a new PID.
  info = { version: '2.6.0', pid: 42002 };
  await assert.rejects(
    listOpenCodeSessions({ env, homeDir: emptyHome, fallbackToOsHome: false, cursor: page1.nextCursor }),
    err => err.reason === 'invalid_argument' && /cursor/i.test(err.message),
    'mid-pagination PID restart on env URL must throw stale invalid_argument',
  );

  // Version change on the same URL also converts to stale invalid_argument.
  info = { version: '2.7.0', pid: 41001 };
  await assert.rejects(
    listOpenCodeSessions({ env, homeDir: emptyHome, fallbackToOsHome: false, cursor: page1.nextCursor }),
    err => err.reason === 'invalid_argument' && /cursor/i.test(err.message),
    'mid-pagination version change on env URL must throw stale invalid_argument',
  );

  // Non-pagination expectedService check (sendOpenCodePrompt) preserves route_unverified + serviceChanged: true.
  await assert.rejects(
    sendOpenCodePrompt({
      sessionId: 'ses_page1_item',
      expectedService: serviceIdentity,
      messageId: 'msg-r8-service-changed',
      text: 'Do not send to restarted service',
      env,
      homeDir: emptyHome,
      fallbackToOsHome: false,
    }),
    err => err.reason === 'route_unverified' && err.deliveryUnknown === false && err.serviceChanged === true,
  );
});

test('R9 [C6 P1-1]: fetchSessionsPage bounds /api/session/active below call deadline, skips when <=500ms left, and aborts immediately on /api/session failure', async t => {
  // 1. Stalled /api/session/active under finite deadline degrades gracefully without failing succeeded /api/session listing.
  {
    let activeHits = 0;
    let activeSocketsClosed = 0;
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.6.0', pid: process.pid }));
        return;
      }
      if (req.url === '/api/session/active') {
        activeHits++;
        res.once('close', () => { activeSocketsClosed++; });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        return; // intentionally stalls forever
      }
      if (req.url.startsWith('/api/session?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'ses_active_stall_ok', title: 'Listed Despite Active Stall' }], cursor: { next: null } }));
        return;
      }
      res.writeHead(404).end();
    });
    server.on('connection', s => {
      sockets.add(s);
      s.on('error', () => {});
      s.once('close', () => sockets.delete(s));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    });
    const opencode = { url: `http://127.0.0.1:${server.address().port}` };

    const call = startCall({ deadlineMs: 6_000 });
    try {
      const t0 = Date.now();
      const res = await listOpenCodeSessions({ env: {}, opencode, signal: call.signal, timeoutMs: 8_000 });
      const elapsed = Date.now() - t0;
      assert.deepEqual(res.conversations.map(c => [c.id, c.status]), [['ses_active_stall_ok', 'idle']]);
      assert.equal(activeHits, 1);
      assert.ok(elapsed < 5_500, `active probe must cap at 2.5s below 6s call deadline (elapsed ${elapsed}ms)`);
    } finally {
      call.dispose();
    }
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.ok(activeSocketsClosed >= 1, 'timed-out active socket must be closed');
  }

  // 2. Active probe is capped at remainingMs(signal) - 500 when finite budget < 3s, and skipped completely when <= 500ms remains.
  {
    let activeCalls = 0;
    let activeTimerMs = null;
    const origSetTimeout = globalThis.setTimeout;
    const fastOpencode = {
      url: 'http://127.0.0.1:4194',
      fetch: url => {
        const { pathname } = new URL(url);
        if (pathname === '/api/info') return Promise.resolve(Response.json({ version: '2.6.0', pid: process.pid }));
        if (pathname === '/api/session/active') {
          activeCalls++;
          return Promise.resolve(Response.json({}));
        }
        return Promise.resolve(Response.json({ data: [{ id: 'ses_tight_ok', title: 'Tight OK' }], cursor: { next: null } }));
      },
    };

    // 2a. With 1_600ms call deadline and 8_000ms readTimeoutMs, activeBudget is strictly <= rem - 500 (<= 1_100ms, < 2_500ms).
    const midCall = startCall({ deadlineMs: 1_600 });
    const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (typeof ms === 'number' && ms > 0 && ms <= 1_100) activeTimerMs = ms;
      return origSetTimeout(fn, ms, ...args);
    });
    try {
      const res = await listOpenCodeSessions({ env: {}, opencode: fastOpencode, signal: midCall.signal, timeoutMs: 8_000 });
      assert.deepEqual(res.conversations.map(c => c.id), ['ses_tight_ok']);
      assert.equal(activeCalls, 1);
      assert.ok(activeTimerMs !== null && activeTimerMs > 0 && activeTimerMs <= 1_100, `expected activeBudget <= 1100ms, got ${activeTimerMs}`);
    } finally {
      timerMock.mock.restore();
      midCall.dispose();
    }

    // 2b. With <= 500ms remaining, /api/session/active is skipped completely.
    const tightCall = startCall({ deadlineMs: 450 });
    try {
      const callsBefore = activeCalls;
      const res = await listOpenCodeSessions({ env: {}, opencode: fastOpencode, signal: tightCall.signal, timeoutMs: 8_000 });
      assert.deepEqual(res.conversations.map(c => c.id), ['ses_tight_ok']);
      assert.equal(activeCalls, callsBefore, '/api/session/active must be skipped when <= 500ms remains');
    } finally {
      tightCall.dispose();
    }
  }

  // 3. When /api/session returns status !== 200 or rejects, activeController aborts /api/session/active immediately.
  {
    for (const failMode of ['status_500', 'reject_reset']) {
      let activeAborted = false;
      let activeStarted = false;
      const opencode = {
        url: 'http://127.0.0.1:4195',
        fetch: (url, { signal }) => {
          const { pathname } = new URL(url);
          if (pathname === '/api/info') return Promise.resolve(Response.json({ version: '2.6.0', pid: process.pid }));
          if (pathname === '/api/session/active') {
            activeStarted = true;
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                activeAborted = true;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          if (failMode === 'status_500') return Promise.resolve(new Response('boom', { status: 500 }));
          return Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        },
      };
      const t0 = Date.now();
      await assert.rejects(
        listOpenCodeSessions({ env: {}, opencode, timeoutMs: 8_000 }),
        err => err.reason === 'route_unavailable',
      );
      const elapsed = Date.now() - t0;
      assert.equal(activeStarted, true, `${failMode}: active probe started`);
      assert.equal(activeAborted, true, `${failMode}: activeController must abort immediately`);
      assert.ok(elapsed < 500, `${failMode}: must not wait for active timeout (took ${elapsed}ms)`);
    }
  }
});

test('R9 [C6 P1-4]: getOpenCodeSession refreshes disk discovery once on target_unavailable when registrations change and makes zero extra HTTP calls otherwise', async t => {
  const stateDir = makePrivateTempDir(t, 'bridge-oc-r9-get-');

  const writeReg = (file, port, pid = process.pid) => fs.writeFileSync(
    path.join(stateDir, file),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, pid, version: '2.6.0' }),
    { mode: 0o600 },
  );
  writeReg('service.json', 4301);

  const requests = [];
  let spawnBetaOnFirstMiss = true;
  const opencode = {
    stateDir,
    fetch: async url => {
      const { port, pathname } = new URL(url);
      requests.push(`${port}${pathname}`);
      if (pathname === '/api/info') return Response.json({ version: '2.6.0', pid: process.pid });
      if (port === '4301' && pathname === '/api/session/ses_newly_registered') {
        if (spawnBetaOnFirstMiss) {
          spawnBetaOnFirstMiss = false;
          writeReg('service-beta.json', 4302);
        }
        return new Response(null, { status: 404 });
      }
      if (port === '4302' && pathname === '/api/session/ses_newly_registered') {
        return Response.json({ data: { id: 'ses_newly_registered', title: 'Late Beta Session' } });
      }
      return new Response(null, { status: 404 });
    },
  };

  // 1. New channel appears on disk after initial discovery -> retries once and finds session.
  const found = await getOpenCodeSession({ env: {}, sessionId: 'ses_newly_registered', opencode });
  assert.equal(found.session.id, 'ses_newly_registered');
  assert.equal(found.serviceIdentity.channel, 'beta');
  assert.ok(requests.includes('4302/api/session/ses_newly_registered'));

  // 2. Truly missing session with no disk change -> zero extra HTTP retry requests!
  requests.length = 0;
  await assert.rejects(
    getOpenCodeSession({ env: {}, sessionId: 'ses_truly_missing', opencode }),
    err => err.reason === 'target_unavailable',
  );
  assert.deepEqual(requests, [
    '4301/api/info',
    '4301/api/session/ses_truly_missing',
    '4302/api/info',
    '4302/api/session/ses_truly_missing',
  ]);

  // 3. Corrupt sibling file appears on disk (issues.length changes 0 -> 1) -> retries once and fails closed with state_unavailable.
  let corruptOnMiss = true;
  const opencodeCorrupt = {
    stateDir,
    fetch: async url => {
      const { port, pathname } = new URL(url);
      if (pathname === '/api/info') return Response.json({ version: '2.6.0', pid: process.pid });
      if (port === '4301' && corruptOnMiss) {
        corruptOnMiss = false;
        fs.writeFileSync(path.join(stateDir, 'service-corrupt.json'), '{bad-json', { mode: 0o600 });
      }
      return new Response(null, { status: 404 });
    },
  };
  await assert.rejects(
    getOpenCodeSession({ env: {}, sessionId: 'ses_missing_corrupt', opencode: opencodeCorrupt }),
    err => err.reason === 'state_unavailable',
  );
});

test('R9 [C6 P2-1, P2-2, P2-3]: pinned pagination ignores unrelated corrupt siblings, channel-transition cursors survive vanished prior channels, and non-advancing cursors fail with protocol_incompatible', async t => {
  // 1. [C6 P2-1] Unrelated corrupt sibling must not mask serviceChanged stale-cursor or route_unverified timeout on pinned page.
  {
    const stateDir = makePrivateTempDir(t, 'bridge-oc-r9-p21-');
    fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({
      url: 'http://127.0.0.1:4311', pid: process.pid, version: '2.6.0',
    }), { mode: 0o600 });

    let infoMode = 'ok';
    const opencode = {
      stateDir,
      fetch: async (url, { signal }) => {
        const { pathname } = new URL(url);
        if (pathname === '/api/info') {
          if (infoMode === 'changed') return Response.json({ pid: process.pid, version: '2.7.0' });
          if (infoMode === 'timeout') {
            return new Promise((_resolve, reject) => {
              const keepAlive = setTimeout(() => {}, 2_000);
              const onAbort = () => {
                clearTimeout(keepAlive);
                reject(Object.assign(new Error('timeout'), { name: 'AbortError' }));
              };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          return Response.json({ pid: process.pid, version: '2.6.0' });
        }
        if (pathname === '/api/session/active') return Response.json({});
        return Response.json({ data: [{ id: 'ses_p1' }], cursor: { next: 'cur_p2' } });
      },
    };

    const page1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.ok(page1.nextCursor);

    // Add unrelated corrupt sibling file before page 2!
    fs.writeFileSync(path.join(stateDir, 'service-corrupt.json'), '{not-json', { mode: 0o600 });

    // (a) serviceChanged (version mismatch on pinned service): without clearing issues, corrupt sibling would mask as state_unavailable!
    // Write matching version in service.json? Wait: service.json has version '2.6.0' -> probe returns route_unverified on version mismatch.
    // Use no version pin in service.json so expectedService.version check triggers serviceChanged: true!
    fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({
      url: 'http://127.0.0.1:4311', pid: process.pid,
    }), { mode: 0o600 });
    infoMode = 'changed';
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: page1.nextCursor }),
      err => err.reason === 'invalid_argument' && /cursor/i.test(err.message),
      'corrupt sibling must not mask serviceChanged stale-cursor detection',
    );

    // (b) Transient timeout on pinned channel -> route_unverified, NOT state_unavailable from corrupt sibling!
    infoMode = 'timeout';
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: page1.nextCursor, timeoutMs: 80 }),
      err => err.reason === 'route_unverified',
      'corrupt sibling must not mask transient route_unverified timeout on pinned page',
    );
  }

  // 2. [C6 P2-2] Channel-transition cursor (!page.cursor) survives disappearance/rotation of exhausted prior disk channel in disk order.
  {
    const stateDir = makePrivateTempDir(t, 'bridge-oc-r9-p22-');
    const writeCh = (name, port) => fs.writeFileSync(
      path.join(stateDir, name),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
      { mode: 0o600 },
    );
    writeCh('service.json', 4321);
    writeCh('service-alpha.json', 4322);
    writeCh('service-beta.json', 4323);
    writeCh('service-gamma.json', 4324);

    const visitedPorts = [];
    const opencode = {
      stateDir,
      fetch: async url => {
        const { port, pathname, searchParams } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        visitedPorts.push([port, searchParams.get('cursor')]);
        // service-alpha has 2 pages so we can also test strict mid-channel stale cursor when alpha disappears!
        const next = port === '4322' && !searchParams.get('cursor') ? 'alpha_p2' : null;
        return Response.json({ data: [{ id: `ses_${port}_${next ?? 'end'}` }], cursor: { next } });
      },
    };

    // Page 1: service.json (default) finishes -> transition cursor (!page.cursor).
    const p1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.ok(p1.nextCursor);
    assert.deepEqual(p1.conversations.map(c => c.id), ['ses_4321_end']);

    // Prior channel service.json disappears before Page 2 -> must still advance to service-alpha.json!
    fs.unlinkSync(path.join(stateDir, 'service.json'));
    const p2 = await listOpenCodeSessions({ env: {}, opencode, cursor: p1.nextCursor });
    assert.ok(p2.nextCursor);
    assert.deepEqual(p2.conversations.map(c => c.id), ['ses_4322_alpha_p2']);

    // Finish alpha (page 2 of alpha -> transition cursor to beta).
    const p3 = await listOpenCodeSessions({ env: {}, opencode, cursor: p2.nextCursor });
    assert.ok(p3.nextCursor);
    assert.deepEqual(p3.conversations.map(c => c.id), ['ses_4322_end']);

    // Mid-channel cursor p2.nextCursor MUST remain strictly stale if alpha disappears!
    fs.unlinkSync(path.join(stateDir, 'service-alpha.json'));
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: p2.nextCursor }),
      err => err.reason === 'invalid_argument',
      'non-null mid-channel cursor must remain strictly stale when its channel disappears',
    );

    // Exhausted-channel transition cursor p3.nextCursor STILL advances past vanished alpha to beta!
    const p4 = await listOpenCodeSessions({ env: {}, opencode, cursor: p3.nextCursor });
    assert.ok(p4.nextCursor);
    assert.deepEqual(p4.conversations.map(c => c.id), ['ses_4323_end']);

    // Now delete beta AND re-add alpha (channel < 'beta') -> transition cursor from beta must skip alpha and advance strictly to gamma!
    fs.unlinkSync(path.join(stateDir, 'service-beta.json'));
    writeCh('service-alpha.json', 4322);
    const p5 = await listOpenCodeSessions({ env: {}, opencode, cursor: p4.nextCursor });
    assert.equal(p5.nextCursor, null);
    assert.deepEqual(p5.conversations.map(c => c.id), ['ses_4324_end']);
    assert.deepEqual(visitedPorts, [
      ['4321', null],
      ['4322', null],
      ['4322', 'alpha_p2'],
      ['4323', null],
      ['4324', null],
    ]);

    // If remaining channel gamma is also removed before transitioning -> stale invalid_argument!
    fs.unlinkSync(path.join(stateDir, 'service-gamma.json'));
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: p4.nextCursor }),
      err => err.reason === 'invalid_argument',
    );
  }

  // 3. [C6 P2-3] Non-advancing upstream cursor is rejected as protocol_incompatible (liveServiceError: true).
  {
    const opencode = {
      url: 'http://127.0.0.1:4331',
      fetch: async url => {
        const { pathname } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        return Response.json({ data: [{ id: 'ses_loop_1' }], cursor: { next: 'stuck_cursor_token' } });
      },
    };
    const p1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.ok(p1.nextCursor);
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: p1.nextCursor }),
      err => err.reason === 'protocol_incompatible' && err.liveServiceError === true && /non-advancing/i.test(err.message),
    );
    const panelRes = await listPanelCatalog({ config: { env: {}, opencode }, cursor: p1.nextCursor });
    assert.equal(panelRes.next_cursor, null);
    assert.ok(panelRes.warnings.some(w => /incompatible OpenCode server/i.test(w)));
  }
});

test('R9 [C7 P1-2]: Transfer-Encoding: identity (and non-final chunked) 409 + TCP RST rejects as delivery_unconfirmed, never id_conflict', async t => {
  // 1. Real TCP socket sending HTTP 409 + Transfer-Encoding: identity + partial JSON + TCP RST.
  {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      let headers = '';
      const onData = chunk => {
        headers += chunk.toString('latin1');
        if (!headers.includes('\r\n\r\n')) return;
        socket.off('data', onData);
        socket.resume();
        const requestLine = headers.slice(0, headers.indexOf('\r\n'));
        if (requestLine.startsWith('GET /api/info ')) {
          const body = JSON.stringify({ version: '2.5.0', pid: process.pid });
          socket.end(
            'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
            'Connection: close\r\n\r\n' +
            body,
          );
          return;
        }
        if (requestLine.startsWith('POST /api/session/ses_te_identity/prompt ')) {
          socket.write(
            'HTTP/1.1 409 Conflict\r\n' +
            'Transfer-Encoding: identity\r\n' +
            'Content-Type: application/json\r\n' +
            'Connection: close\r\n\r\n' +
            '{"error":{"code":"session_',
            () => {
              setTimeout(() => {
                if (!socket.destroyed) socket.resetAndDestroy();
              }, 25);
            },
          );
          return;
        }
        socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      };
      socket.on('data', onData);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    });

    const url = `http://127.0.0.1:${server.address().port}`;
    for (const [label, text] of [['small_post', 'hello'], ['large_post', 'z'.repeat(512 * 1024)]]) {
      await assert.rejects(
        sendOpenCodePrompt({
          sessionId: 'ses_te_identity',
          messageId: `msg-te-identity-${label}`,
          text,
          opencode: { url },
        }),
        err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
        `${label}: Transfer-Encoding: identity 409 + TCP RST must reject as delivery_unconfirmed, never id_conflict`,
      );
    }
  }

  // 2. Deterministic Transfer-Encoding header matrix: non-final chunked fails closed; gzip, chunked preserves complete 409.
  {
    const sessionId = 'ses_te_matrix';
    let teHeader;
    const mock = t.mock.method(http, 'request', (options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        const socket = { remoteAddress: '127.0.0.1' };
        req.emit('socket', socket);
        if (options.path === '/api/info') {
          const infoBody = JSON.stringify({ version: '2.5.0', pid: process.pid });
          onResponse(Object.assign(Readable.from([infoBody]), {
            socket,
            complete: true,
            statusCode: 200,
            headers: { 'content-length': String(Buffer.byteLength(infoBody)) },
          }));
          return;
        }
        const body = JSON.stringify({ error: { code: 'session_busy', message: 'Busy' } });
        const res = new EventEmitter();
        res.socket = socket;
        res.complete = false;
        res.destroy = () => {};
        res.statusCode = 409;
        res.headers = { 'transfer-encoding': teHeader };
        onResponse(res);
        queueMicrotask(() => {
          req.emit('error', Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' }));
          queueMicrotask(() => {
            res.emit('data', Buffer.from(body));
            res.complete = true;
            res.emit('end');
          });
        });
      };
      return req;
    });
    try {
      const opencode = { url: 'http://127.0.0.1:4341' };
      for (const badTe of ['identity', 'chunked, identity', ['chunked', 'gzip'], 'gzip']) {
        teHeader = badTe;
        await assert.rejects(
          sendOpenCodePrompt({ sessionId, messageId: `msg-bad-te-${String(badTe)}`, text: 'hi', opencode }),
          err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
          `Transfer-Encoding ${JSON.stringify(badTe)} must NOT defer ECONNRESET`,
        );
      }
      for (const goodTe of ['chunked', 'gzip, chunked', ['gzip', 'chunked']]) {
        teHeader = goodTe;
        await assert.rejects(
          sendOpenCodePrompt({ sessionId, messageId: `msg-good-te-${String(goodTe)}`, text: 'hi', opencode }),
          err => err.reason === 'target_busy' && err.deliveryUnknown === false,
          `Transfer-Encoding ${JSON.stringify(goodTe)} ends with chunked and may safely defer ECONNRESET`,
        );
      }
    } finally {
      mock.mock.restore();
    }
  }
});

test('R10 [C6 P1-1]: vanished channel pagination uses service-${channel}.json sort keys so prefix-sharing and mixed-case channels never drop or duplicate', async t => {
  // 1. Hyphenated & dotted prefix-sharing channels: service-dev-1.json < service-dev.json and service-v2.1.json < service-v2.json
  {
    const stateDir = makePrivateTempDir(t, 'bridge-oc-r10-prefix-');
    const writeCh = (name, port) => fs.writeFileSync(
      path.join(stateDir, name),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
      { mode: 0o600 },
    );
    writeCh('service-dev-1.json', 4401);
    writeCh('service-dev.json', 4402);
    writeCh('service-v2.1.json', 4403);
    writeCh('service-v2.json', 4404);

    const visited = [];
    const opencode = {
      stateDir,
      fetch: async url => {
        const { port, pathname } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        visited.push(port);
        return Response.json({ data: [{ id: `ses_${port}` }], cursor: { next: null } });
      },
    };

    // Page 1 visits dev-1 (first on disk: '-' < '.')
    const p1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.deepEqual(p1.conversations.map(c => c.id), ['ses_4401']);
    assert.ok(p1.nextCursor);

    // Delete dev-1 before page 2 -> must advance to dev (NOT drop dev!)
    fs.unlinkSync(path.join(stateDir, 'service-dev-1.json'));
    const p2 = await listOpenCodeSessions({ env: {}, opencode, cursor: p1.nextCursor });
    assert.deepEqual(p2.conversations.map(c => c.id), ['ses_4402']);
    assert.ok(p2.nextCursor);

    // Delete dev AND re-add dev-1 before page 3 -> must skip dev-1 (NO duplicate!) and advance to v2.1
    fs.unlinkSync(path.join(stateDir, 'service-dev.json'));
    writeCh('service-dev-1.json', 4401);
    const p3 = await listOpenCodeSessions({ env: {}, opencode, cursor: p2.nextCursor });
    assert.deepEqual(p3.conversations.map(c => c.id), ['ses_4403']);
    assert.ok(p3.nextCursor);

    // Delete v2.1 before page 4 -> must advance to v2 (NOT drop v2!)
    fs.unlinkSync(path.join(stateDir, 'service-v2.1.json'));
    const p4 = await listOpenCodeSessions({ env: {}, opencode, cursor: p3.nextCursor });
    assert.deepEqual(p4.conversations.map(c => c.id), ['ses_4404']);
    assert.equal(p4.nextCursor, null);
    assert.deepEqual(visited, ['4401', '4402', '4403', '4404']);

    // Delete v2 AND re-add v2.1 -> re-using p3.nextCursor from vanished v2.1 should fail stale if v2 is gone,
    // and transition cursor from v2 (if another existed) would never revisit v2.1.
    fs.unlinkSync(path.join(stateDir, 'service-v2.json'));
    writeCh('service-v2.1.json', 4403);
    await assert.rejects(
      listOpenCodeSessions({ env: {}, opencode, cursor: p3.nextCursor }),
      err => err.reason === 'invalid_argument',
    );
  }

  // 2. Mixed-case Windows SERVICE-*.json filenames align between disk ordering and vanished-channel pagination
  {
    const realStateDir = makePrivateTempDir(t, 'bridge-oc-r10-case-');
    const files = new Map([
      ['SERVICE-alpha.JSON', JSON.stringify({ url: 'http://127.0.0.1:4411', pid: process.pid, version: '2.6.0' })],
      ['service-Beta.json', JSON.stringify({ url: 'http://127.0.0.1:4412', pid: process.pid, version: '2.6.0' })],
      ['SERVICE-gamma.json', JSON.stringify({ url: 'http://127.0.0.1:4413', pid: process.pid, version: '2.6.0' })],
    ]);
    for (const [name, content] of files) {
      fs.writeFileSync(path.join(realStateDir, name), content, { mode: 0o600 });
    }

    const win32 = win32StateDirShim(realStateDir);
    const visited = [];
    const opencode = {
      stateDir: win32.stateDir,
      fs: win32.fsImpl,
      fetch: async url => {
        const { port, pathname } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        visited.push(port);
        return Response.json({ data: [{ id: `ses_${port}` }], cursor: { next: null } });
      },
    };

    const p1 = await listOpenCodeSessions({ env: {}, opencode, platform: 'win32' });
    assert.deepEqual(p1.conversations.map(c => c.id), ['ses_4411']);
    assert.ok(p1.nextCursor);

    // Remove SERVICE-alpha.JSON -> must advance to service-Beta.json (NOT drop mixed-case Beta!)
    fs.unlinkSync(path.join(realStateDir, 'SERVICE-alpha.JSON'));
    const p2 = await listOpenCodeSessions({ env: {}, opencode, platform: 'win32', cursor: p1.nextCursor });
    assert.deepEqual(p2.conversations.map(c => c.id), ['ses_4412']);
    assert.ok(p2.nextCursor);

    // Remove service-Beta.json and restore SERVICE-alpha.JSON -> must skip alpha and advance to SERVICE-gamma.json
    fs.unlinkSync(path.join(realStateDir, 'service-Beta.json'));
    fs.writeFileSync(path.join(realStateDir, 'SERVICE-alpha.JSON'), files.get('SERVICE-alpha.JSON'), { mode: 0o600 });
    const p3 = await listOpenCodeSessions({ env: {}, opencode, platform: 'win32', cursor: p2.nextCursor });
    assert.deepEqual(p3.conversations.map(c => c.id), ['ses_4413']);
    assert.equal(p3.nextCursor, null);
    assert.deepEqual(visited, ['4411', '4412', '4413']);
  }
});

test('R10 [C6 P2-1]: initial paginated listing warns when sibling registrations are damaged and listPanelCatalog forwards only allowlisted warnings', async t => {
  const root = makePrivateTempDir(t, 'bridge-oc-r10-issues-');
  const ocDir = path.join(root, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(ocDir, 0o700);
  fs.writeFileSync(path.join(ocDir, 'service.json'), JSON.stringify({
    url: 'http://127.0.0.1:4421', pid: process.pid, version: '2.6.0',
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(ocDir, 'service-beta.json'), JSON.stringify({
    url: 'http://127.0.0.1:4422', pid: process.pid, version: '2.6.0',
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(ocDir, 'service-corrupt.json'), '{not-valid-json', { mode: 0o600 });

  const fetch = async url => {
    const { port, pathname } = new URL(url);
    if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
    if (pathname === '/api/session/active') return Response.json({});
    return Response.json({ data: [{ id: `ses_${port}` }], cursor: { next: null } });
  };

  // 1. listOpenCodeSessions warns on initial page (!page && discovered.issues.length > 0), not on page 2.
  const page1 = await listOpenCodeSessions({ env: {}, opencode: { stateDir: ocDir, fetch } });
  assert.deepEqual(page1.conversations.map(c => c.id), ['ses_4421']);
  assert.ok(page1.nextCursor);
  assert.deepEqual(page1.warnings, [OPENCODE_REGISTRATION_ISSUES_WARNING]);

  const page2 = await listOpenCodeSessions({ env: {}, opencode: { stateDir: ocDir, fetch }, cursor: page1.nextCursor });
  assert.deepEqual(page2.conversations.map(c => c.id), ['ses_4422']);
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(page2.warnings, []);

  // 2. listPanelCatalog forwards the allowlisted registration warning into warnings & publicWarnings on page 1,
  //    and strips non-allowlisted raw warnings from custom seams.
  const panelPage1 = await listPanelCatalog({
    config: { env: {}, opencode: { stateDir: ocDir, fetch } },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  });
  assert.deepEqual(panelPage1.sessions.map(s => s.session_id), ['ses_4421']);
  assert.ok(panelPage1.next_cursor);
  assert.deepEqual(panelPage1.warnings, [OPENCODE_REGISTRATION_ISSUES_WARNING]);
  assert.deepEqual(panelPage1.publicWarnings, [OPENCODE_REGISTRATION_ISSUES_WARNING]);

  const panelPage2 = await listPanelCatalog({
    config: { env: {}, opencode: { stateDir: ocDir, fetch } },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
    cursor: panelPage1.next_cursor,
  });
  assert.deepEqual(panelPage2.sessions.map(s => s.session_id), ['ses_4422']);
  assert.deepEqual(panelPage2.warnings, []);
  assert.deepEqual(panelPage2.publicWarnings, []);

  const seamPanel = await listPanelCatalog({
    config: {
      env: {},
      opencode: {
        async list() {
          return {
            conversations: [{ id: 'ses_seam_1', title: 'Seam' }],
            warnings: [OPENCODE_REGISTRATION_ISSUES_WARNING, 'UNSAFE RAW /secret/path warning'],
          };
        },
      },
    },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  });
  assert.deepEqual(seamPanel.warnings, [OPENCODE_REGISTRATION_ISSUES_WARNING]);
  assert.deepEqual(seamPanel.publicWarnings, [OPENCODE_REGISTRATION_ISSUES_WARNING]);
});

test('R11 [C6 P1-3]: multi-channel session lookup continues past channel-1 503/401/timeout errors to healthy channel 2, and reports failures instead of false target_unavailable when no channel owns the session', async t => {
  const stateDir = makePrivateTempDir(t, 'bridge-oc-r11-p13-');
  const writeReg = (file, port) => fs.writeFileSync(
    path.join(stateDir, file),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
    { mode: 0o600 },
  );
  writeReg('service.json', 4461);
  writeReg('service-beta.json', 4462);

  for (const [mode, expectedReason] of [
    ['503', 'route_unavailable'],
    ['401', 'route_unverified'],
    ['timeout', 'route_unverified'],
  ]) {
    let channel2HasSession = true;
    const seen = [];
    const opencode = {
      stateDir,
      fetch: async (url, { signal }) => {
        const { port, pathname } = new URL(url);
        seen.push(`${port}${pathname}`);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (port === '4461') {
          if (mode === '503') return new Response('starting', { status: 503 });
          if (mode === '401') return new Response('unauthorized', { status: 401 });
          return new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 2_000);
            const onAbort = () => {
              clearTimeout(keepAlive);
              reject(Object.assign(new Error('timeout'), { name: 'AbortError' }));
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (channel2HasSession) {
          return Response.json({ data: { id: 'ses_on_ch2', title: `Found after ${mode}` } });
        }
        return new Response(null, { status: 404 });
      },
    };

    // 1. Healthy channel 2 owns the session -> resolves despite channel 1 failing /api/session/:id.
    const found = await getOpenCodeSession({ env: {}, sessionId: 'ses_on_ch2', opencode, timeoutMs: 80 });
    assert.equal(found.session.id, 'ses_on_ch2', `${mode}: must resolve session on channel 2`);
    assert.equal(found.serviceIdentity.channel, 'beta');
    assert.ok(seen.includes('4461/api/session/ses_on_ch2'));
    assert.ok(seen.includes('4462/api/session/ses_on_ch2'));

    // 2. Neither channel owns the session -> reports channel 1 failure rather than false target_unavailable.
    seen.length = 0;
    channel2HasSession = false;
    await assert.rejects(
      getOpenCodeSession({ env: {}, sessionId: 'ses_absent', opencode, timeoutMs: 80 }),
      err => err.reason === expectedReason && err.liveServiceError === true,
      `${mode}: must report ${expectedReason} instead of false target_unavailable when channel 2 returns 404`,
    );
    assert.ok(seen.includes('4461/api/session/ses_absent'));
    assert.ok(seen.includes('4462/api/session/ses_absent'));
  }

  // 3. access_denied from readSession still aborts immediately without probing channel 2.
  const { resolveLiveOpenCodeService } = await import('../lib/providers/opencode/service.mjs');
  const probed = [];
  await assert.rejects(
    resolveLiveOpenCodeService({
      env: {},
      opencode: {
        stateDir,
        fetch: async url => {
          const { port } = new URL(url);
          probed.push(port);
          return Response.json({ pid: process.pid, version: '2.6.0' });
        },
      },
      readSession: async () => {
        const err = new Error('blocked');
        err.reason = 'access_denied';
        throw err;
      },
    }),
    err => err.reason === 'access_denied',
  );
  assert.deepEqual(probed, ['4461']);
});

test('R11 [C6 P2-1]: primary service.json and sibling service-default.json keep distinct sortKeys and never collide during pagination or vanished-channel recovery', async t => {
  // 1. Both service.json and service-default.json present alongside alpha & gamma — normal + vanished-channel pagination.
  {
    const stateDir = makePrivateTempDir(t, 'bridge-oc-r11-default-');
    const writeCh = (name, port) => fs.writeFileSync(
      path.join(stateDir, name),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
      { mode: 0o600 },
    );
    writeCh('service.json', 4471);
    writeCh('service-alpha.json', 4472);
    writeCh('service-default.json', 4473);
    writeCh('service-gamma.json', 4474);

    const visited = [];
    const opencode = {
      stateDir,
      fetch: async url => {
        const { port, pathname } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        visited.push(port);
        return Response.json({ data: [{ id: `ses_${port}` }], cursor: { next: null } });
      },
    };

    // Page 1: primary service.json (sortKey: '').
    const p1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.deepEqual(p1.conversations.map(c => c.id), ['ses_4471']);
    assert.ok(p1.nextCursor);

    // Vanish service.json before Page 2 -> must advance to alpha (and retain service-default.json downstream!).
    fs.unlinkSync(path.join(stateDir, 'service.json'));
    const p2 = await listOpenCodeSessions({ env: {}, opencode, cursor: p1.nextCursor });
    assert.deepEqual(p2.conversations.map(c => c.id), ['ses_4472']);
    assert.ok(p2.nextCursor);

    // Vanish service-alpha.json before Page 3 -> must advance to service-default.json (NOT drop it!).
    fs.unlinkSync(path.join(stateDir, 'service-alpha.json'));
    const p3 = await listOpenCodeSessions({ env: {}, opencode, cursor: p2.nextCursor });
    assert.deepEqual(p3.conversations.map(c => c.id), ['ses_4473']);
    assert.ok(p3.nextCursor);

    // Vanish service-default.json AND restore service.json + service-alpha.json -> must skip both and advance strictly to gamma!
    fs.unlinkSync(path.join(stateDir, 'service-default.json'));
    writeCh('service.json', 4471);
    writeCh('service-alpha.json', 4472);
    const p4 = await listOpenCodeSessions({ env: {}, opencode, cursor: p3.nextCursor });
    assert.deepEqual(p4.conversations.map(c => c.id), ['ses_4474']);
    assert.equal(p4.nextCursor, null);
    assert.deepEqual(visited, ['4471', '4472', '4473', '4474']);
  }

  // 2. Even if service.json and service-default.json share the exact same origin & pid, registrationIndex distinguishes them via sortKey.
  {
    const stateDir = makePrivateTempDir(t, 'bridge-oc-r11-same-origin-');
    const writeCh = (name, port) => fs.writeFileSync(
      path.join(stateDir, name),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
      { mode: 0o600 },
    );
    writeCh('service.json', 4481);
    writeCh('service-alpha.json', 4482);
    writeCh('service-default.json', 4481);

    const visited = [];
    const opencode = {
      stateDir,
      fetch: async url => {
        const { port, pathname } = new URL(url);
        if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
        if (pathname === '/api/session/active') return Response.json({});
        visited.push(port);
        return Response.json({ data: [{ id: `ses_${port}` }], cursor: { next: null } });
      },
    };

    const p1 = await listOpenCodeSessions({ env: {}, opencode });
    assert.deepEqual(p1.conversations.map(c => c.id), ['ses_4481']);
    assert.ok(p1.nextCursor, 'service.json must not collide with trailing service-default.json');
    const p2 = await listOpenCodeSessions({ env: {}, opencode, cursor: p1.nextCursor });
    assert.deepEqual(p2.conversations.map(c => c.id), ['ses_4482']);
    assert.ok(p2.nextCursor);
    const p3 = await listOpenCodeSessions({ env: {}, opencode, cursor: p2.nextCursor });
    assert.deepEqual(p3.conversations.map(c => c.id), ['ses_4481']);
    assert.equal(p3.nextCursor, null);
    assert.deepEqual(visited, ['4481', '4482', '4481']);
  }
});

test('R13 [C6 P1-1]: sub-millisecond remaining call deadline propagates BRIDGE_DEADLINE through classifyReadFetchError and collectAllChannelSessions', async t => {
  const stateDir = makePrivateTempDir(t, 'bridge-oc-r13-subms-');
  const writeCh = (name, port) => fs.writeFileSync(
    path.join(stateDir, name),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '2.6.0' }),
    { mode: 0o600 },
  );
  writeCh('service.json', 4491);
  writeCh('service-beta.json', 4492);

  // 1. getOpenCodeSession -> readOpenCodeSession -> classifyReadFetchError propagates sub-ms BRIDGE_DEADLINE.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    const seen = [];
    try {
      await assert.rejects(
        getOpenCodeSession({
          env: {},
          sessionId: 'ses_r13_subms',
          signal: call.signal,
          opencode: {
            stateDir,
            fetch: async url => {
              const parsed = new URL(url);
              seen.push(`${parsed.port}${parsed.pathname}`);
              if (parsed.pathname === '/api/info') {
                // Leave 0.4ms remaining (not yet aborted) before /api/session/ses_r13_subms runs.
                fakeNow = baseNow + 499.6;
                return Response.json({ pid: process.pid, version: '2.6.0' });
              }
              return Response.json({ data: { id: 'ses_r13_subms' } });
            },
          },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
      assert.equal(call.signal.aborted, false);
      assert.deepEqual(seen, ['4491/api/info'], 'sub-ms deadline must abort before /api/session/:id and skip channel 2');
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. listOpenCodeSessions (paginated) -> fetchSessionsPage -> classifyReadFetchError propagates sub-ms BRIDGE_DEADLINE.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    const seen = [];
    try {
      await assert.rejects(
        listOpenCodeSessions({
          env: {},
          signal: call.signal,
          opencode: {
            stateDir,
            fetch: async url => {
              const parsed = new URL(url);
              seen.push(`${parsed.port}${parsed.pathname}`);
              if (parsed.pathname === '/api/info') {
                fakeNow = baseNow + 499.6;
                return Response.json({ pid: process.pid, version: '2.6.0' });
              }
              return Response.json({ data: [], cursor: { next: null } });
            },
          },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
      assert.equal(call.signal.aborted, false);
      assert.deepEqual(seen, ['4491/api/info']);
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. listOpenCodeSessions({ collectChannels: true, paginate: false }) -> collectAllChannelSessions
  //    rethrows sub-ms BRIDGE_DEADLINE on channel 2 instead of swallowing it as a channelFailed warning.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    const seen = [];
    try {
      await assert.rejects(
        listOpenCodeSessions({
          env: {},
          collectChannels: true,
          paginate: false,
          signal: call.signal,
          opencode: {
            stateDir,
            fetch: async url => {
              const parsed = new URL(url);
              seen.push(`${parsed.port}${parsed.pathname}`);
              if (parsed.pathname === '/api/info') {
                return Response.json({ pid: process.pid, version: '2.6.0' });
              }
              if (parsed.pathname === '/api/session/active') {
                return Response.json({});
              }
              // Channel 1 succeeds, leaving 0.4ms before channel 2 starts.
              fakeNow = baseNow + 499.6;
              return Response.json({ data: [{ id: 'ses_ch1_ok', title: 'Ch1' }], cursor: { next: null } });
            },
          },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
      assert.equal(call.signal.aborted, false);
      assert.equal(seen.some(entry => entry.startsWith('4492/')), false, 'channel 2 must fail with BRIDGE_DEADLINE before HTTP dispatch');
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }
});
