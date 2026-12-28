import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  hasOpenCodeCallerMetadata,
  OPENCODE_META_KEY,
  resolveOpenCodeCaller,
  STANDALONE_REPLY_HINT,
  validateOpenCodeSessionId,
} from '../lib/providers/opencode/caller.mjs';
import { opencodeProvider } from '../lib/providers/opencode/index.mjs';
import { getOpenCodeSession } from '../lib/providers/opencode/client.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';

async function startSessionStub(t, { password = 'CALLER_PW', sessions = new Map() } = {}) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 400 }));
      return;
    }
    if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
      res.writeHead(401); res.end(); return;
    }
    if (req.url.startsWith('/api/session/')) {
      const id = decodeURIComponent(req.url.slice('/api/session/'.length));
      const found = sessions.get(id);
      if (!found) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: found }));
      return;
    }
    res.writeHead(404); res.end();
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
  return { url: `http://127.0.0.1:${server.address().port}`, password };
}

test('validateOpenCodeSessionId and hasOpenCodeCallerMetadata enforce strict ses_* format fail-closed', () => {
  assert.equal(validateOpenCodeSessionId('ses_abc123_DEF-456'), 'ses_abc123_DEF-456');
  assert.equal(validateOpenCodeSessionId(`ses_${'a'.repeat(200)}`), `ses_${'a'.repeat(200)}`);
  for (const invalid of ['', 'ses_', 'abc_123', 'ses_bad space', 'ses_../etc', `ses_${'a'.repeat(201)}`, null, 42]) {
    assert.throws(() => validateOpenCodeSessionId(invalid), err => err.reason === 'invalid_argument');
    assert.throws(() => validateOpenCodeSessionId(invalid, { reason: 'caller_invalid' }), err => err.reason === 'caller_invalid' && err.application === 'opencode');
  }

  assert.equal(hasOpenCodeCallerMetadata(null), false);
  assert.equal(hasOpenCodeCallerMetadata({}), false);
  assert.equal(hasOpenCodeCallerMetadata({ [OPENCODE_META_KEY]: 'ses_valid_1' }), true);

  for (const badVal of ['', 'not_ses', 123, null, undefined, {}, ['ses_valid_1']]) {
    assert.throws(
      () => hasOpenCodeCallerMetadata({ [OPENCODE_META_KEY]: badVal }),
      err => err.reason === 'caller_invalid' && err.application === 'opencode',
    );
  }
});

test('resolveOpenCodeCaller verifies main sessions, rejects missing/spoofed/subagent/archived callers, and supports --standalone', async t => {
  const sessions = new Map([
    ['ses_main_ok', { id: 'ses_main_ok', title: 'Main Session', time: { updated: 1765274400000 } }],
    ['ses_child_sub', { id: 'ses_child_sub', parentID: 'ses_main_ok', title: 'Subagent', time: { updated: 1765274400000 } }],
    ['ses_archived_old', { id: 'ses_archived_old', title: 'Archived', time: { updated: 1765274400000, archived: 1765274500000 } }],
  ]);
  const stub = await startSessionStub(t, { sessions });

  // 1. Live service + opencodeClient: true -> verified non-standalone caller
  const viaClient = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
    env: {},
    opencode: stub,
    opencodeClient: true,
  });
  assert.deepEqual(viaClient, { kind: 'opencode', sessionId: 'ses_main_ok', standalone: false });

  // 2. Live service + MULTI_AGENT_BRIDGE_CLIENT=opencode -> verified non-standalone caller
  const viaEnv = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
    opencode: stub,
    opencodeClient: false,
  });
  assert.deepEqual(viaEnv, { kind: 'opencode', sessionId: 'ses_main_ok', standalone: false });

  // 3. Missing _meta['ai.opencode/sessionID'] fails closed with caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({ metadata: {}, env: {}, opencode: stub, opencodeClient: true }),
    err => err.reason === 'caller_invalid' && err.application === 'opencode',
  );

  // 4. Spoofed _meta['ai.opencode/sessionID'] from non-OpenCode client is rejected even when session exists!
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
      env: {},
      opencode: stub,
      opencodeClient: false,
    }),
    err => err.reason === 'caller_invalid' && /only accepted from an OpenCode client/.test(err.message),
  );

  // 5. Non-existent session (404 on live service) -> caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_does_not_exist' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'caller_invalid',
  );

  // 6. Subagent (parentID present) -> access_denied
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_child_sub' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'access_denied' && err.message === 'Only main OpenCode conversations may use bridge tools; subagent calls are refused.',
  );

  // 7. Archived caller -> caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_archived_old' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'caller_invalid' && /archived/.test(err.message),
  );

  // 8. Standalone mode (no service.json configured) with opencodeClient: true -> allows outbound with replyHint
  const standaloneClient = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_standalone_1' },
    env: {},
    opencodeClient: true,
  });
  assert.deepEqual(standaloneClient, {
    kind: 'opencode',
    sessionId: 'ses_standalone_1',
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  });

  // 9. Standalone mode with MULTI_AGENT_BRIDGE_CLIENT=opencode -> also allows outbound with replyHint
  const standaloneEnv = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_standalone_2' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
    opencodeClient: false,
  });
  assert.deepEqual(standaloneEnv, {
    kind: 'opencode',
    sessionId: 'ses_standalone_2',
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  });

  // 10. Standalone mode with bad credentials on live service fails closed when verify: true
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
      env: {},
      opencode: { url: stub.url, password: 'WRONG_PASSWORD' },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'caller_unverified',
  );
});

test('security H4: resolveOpenCodeCaller fails closed on degraded live service (503/500/timeout), live-PID registration, or poisoned URL/service.json while genuine --standalone still works', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-caller-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let mode = '503';
  const sockets = new Set();
  const degradedServer = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (mode === '503') { res.writeHead(503); res.end('Starting'); return; }
    if (mode === '500') { res.writeHead(500); res.end('Internal Error'); return; }
    if (mode === 'timeout') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      return;
    }
    if (mode === 'session_500') {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
        return;
      }
      res.writeHead(500);
      res.end('Session lookup boom');
      return;
    }
    res.writeHead(500);
    res.end();
  });
  degradedServer.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    degradedServer.once('error', reject);
    degradedServer.listen(0, '127.0.0.1', () => { degradedServer.off('error', reject); resolve(); });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (degradedServer.listening) await new Promise(resolve => degradedServer.close(resolve));
  });
  const degradedUrl = `http://127.0.0.1:${degradedServer.address().port}`;

  // 1. Degraded live service (503, 500, timeout on /api/info, and 500 on /api/session/:id) fails closed with caller_unverified (never standalone!).
  for (const nextMode of ['503', '500', 'timeout', 'session_500']) {
    mode = nextMode;
    await assert.rejects(
      resolveOpenCodeCaller({
        metadata: { [OPENCODE_META_KEY]: 'ses_possible_subagent' },
        env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: degradedUrl },
        opencodeClient: true,
        verify: true,
        timeoutMs: 120,
      }),
      err => err.reason === 'caller_unverified' && err.application === 'opencode',
      `degraded mode ${nextMode} must fail closed with caller_unverified`,
    );
  }

  // 2. Live-PID service.json on disk pointing at degraded 503 service fails closed with caller_unverified (never standalone!).
  mode = '503';
  const liveXdg = path.join(root, 'xdg-live');
  fs.mkdirSync(path.join(liveXdg, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(liveXdg, 'opencode', 'service.json'), JSON.stringify({
    url: degradedUrl, pid: process.pid, version: '2.5.0',
  }));
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_live_disk' },
      env: { XDG_STATE_HOME: liveXdg },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'caller_unverified',
  );

  // 3. Poisoned non-loopback URL inside service.json fails closed with state_unavailable (never standalone!).
  const poisonedXdg = path.join(root, 'xdg-poison');
  fs.mkdirSync(path.join(poisonedXdg, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(poisonedXdg, 'opencode', 'service.json'), JSON.stringify({
    url: 'http://evil.example:4096', pid: process.pid, version: '2.5.0',
  }));
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_poison_disk' },
      env: { XDG_STATE_HOME: poisonedXdg },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'state_unavailable' && err.application === 'opencode',
  );

  // 4. Poisoned non-loopback MULTI_AGENT_BRIDGE_OPENCODE_URL fails closed with invalid_argument (never standalone!).
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_poison_env' },
      env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'https://evil.example:4096' },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'invalid_argument' && err.application === 'opencode',
  );

  // 5. Poisoned UNC/relative MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE fails closed with state_unavailable.
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_poison_file' },
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: './relative-service.json' },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'state_unavailable' && err.application === 'opencode',
  );

  // 6. Genuine --standalone with a stale dead-PID service.json and no env override still works with standalone: true + replyHint!
  const deadXdg = path.join(root, 'xdg-dead');
  fs.mkdirSync(path.join(deadXdg, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(deadXdg, 'opencode', 'service.json'), JSON.stringify({
    url: 'http://127.0.0.1:49999', pid: 2147483000, version: '2.5.0',
  }));
  const genuineStandalone = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_genuine_standalone' },
    env: { XDG_STATE_HOME: deadXdg },
    opencodeClient: true,
    verify: true,
  });
  assert.deepEqual(genuineStandalone, {
    kind: 'opencode',
    sessionId: 'ses_genuine_standalone',
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  });
});

test('OpenCode caller cannot become standalone when the observed state directory disappears', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-caller-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'opencode');
  fs.mkdirSync(stateDir);
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === stateDir) fs.rmdirSync(stateDir);
    return readdir(dir, ...args);
  });
  const caller = () => resolveOpenCodeCaller({
    env: { XDG_STATE_HOME: root },
    metadata: { [OPENCODE_META_KEY]: 'ses_child' },
    opencodeClient: true,
  });
  await assert.rejects(caller(), error => error.reason === 'state_unavailable');
  assert.equal((await caller()).standalone, true);
});

test('OpenCode caller cannot become standalone when an enumerated registration disappears', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-caller-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'opencode');
  fs.mkdirSync(stateDir);
  const readdir = fs.readdirSync;
  let first = true;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === stateDir && first) {
      first = false;
      return ['service.json'];
    }
    return readdir(dir, ...args);
  });
  await assert.rejects(resolveOpenCodeCaller({
    env: { XDG_STATE_HOME: root },
    metadata: { [OPENCODE_META_KEY]: 'ses_child' },
    opencodeClient: true,
  }), error => error.reason === 'state_unavailable');
});

test('OpenCode partial 404 preserves live or damaged sibling failures and ignores dead PIDs', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-channels-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const beta = path.join(stateDir, 'service-beta.json');
  fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:4096', pid: 101 }));
  fs.writeFileSync(beta, JSON.stringify({ url: 'http://127.0.0.1:4097', pid: 102 }));
  let live = true;
  const opencode = {
    stateDir,
    isAlive: pid => pid === 101 || live,
    fetch: async url => url.endsWith(':4096/api/info') ? Response.json({ pid: 101, version: '2.6.0' })
      : new Response(null, { status: url.endsWith('/api/info') ? 401 : 404 }),
  };
  const sessionId = 'ses_beta';
  const get = () => getOpenCodeSession({ env: {}, sessionId, opencode });
  const caller = () => resolveOpenCodeCaller({
    env: {}, opencode, opencodeClient: true, metadata: { [OPENCODE_META_KEY]: sessionId },
  });
  await assert.rejects(get(), { reason: 'route_unverified' });
  await assert.rejects(caller(), { reason: 'caller_unverified' });
  live = false;
  await assert.rejects(get(), { reason: 'target_unavailable' });
  await assert.rejects(caller(), { reason: 'caller_invalid' });
  fs.writeFileSync(beta, '{}');
  await assert.rejects(get(), { reason: 'state_unavailable' });
  await assert.rejects(caller(), { reason: 'state_unavailable' });
});

test('OpenCode exact session lookup continues past channel-1 errors to healthy channel 2, fails closed when no channel owns the session, and pins delivery to the verified channel', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-channels-'));
  if (process.platform !== 'win32') fs.chmodSync(stateDir, 0o700);
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  for (const [file, port] of [['service.json', '4096'], ['service-beta.json', '4097']]) {
    fs.writeFileSync(path.join(stateDir, file), JSON.stringify({
      url: 'http://127.0.0.1:' + port, pid: process.pid, password: port,
    }), { mode: 0o600 });
  }
  const sessionId = 'ses_beta';
  const requests = [];
  let defaultStatus = 404;
  let betaMissing = false;
  let child = false;
  const opencode = {
    stateDir,
    async fetch(url, { method, headers, body }) {
      const { port, pathname } = new URL(url);
      if (headers.Authorization !== basicAuthHeader('opencode', port)) return new Response(null, { status: 401 });
      if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.6.0' });
      requests.push(method + ' ' + port);
      if (method === 'POST') return Response.json({ id: JSON.parse(body).id, sessionID: sessionId });
      if (port === '4096') return new Response(null, { status: defaultStatus });
      if (betaMissing) return new Response(null, { status: 404 });
      return Response.json({ id: sessionId, ...(child ? { parentID: 'ses_main' } : {}) });
    },
  };
  const route = { from: { kind: 'claude', id: 'sender' }, to: { kind: 'opencode', id: sessionId } };
  const deliver = commit => opencodeProvider.deliver({
    route, messageId: 'message', message: 'test', who: route.from, config: { env: {}, opencode }, commit,
  });
  assert.equal((await deliver()).acknowledged, true);
  assert.deepEqual(requests.splice(0), ['GET 4096', 'GET 4097', 'POST 4097']);

  const caller = () => resolveOpenCodeCaller({
    env: {}, opencode, opencodeClient: true, metadata: { [OPENCODE_META_KEY]: sessionId },
  });
  child = true;
  await assert.rejects(caller(), error => error.reason === 'access_denied');
  assert.deepEqual(requests.splice(0), ['GET 4096', 'GET 4097']);
  child = false;
  defaultStatus = 403;
  assert.deepEqual(await caller(), { kind: 'opencode', sessionId, standalone: false });
  assert.deepEqual(requests.splice(0), ['GET 4096', 'GET 4097']);

  betaMissing = true;
  await assert.rejects(caller(), error => error.reason === 'caller_unverified');
  assert.deepEqual(requests.splice(0), ['GET 4096', 'GET 4097']);
  betaMissing = false;

  defaultStatus = 404;
  await assert.rejects(deliver(dispatch => {
    fs.unlinkSync(path.join(stateDir, 'service-beta.json'));
    return dispatch();
  }), error => error.reason === 'route_unverified' && error.deliveryUnknown === false);
  assert.deepEqual(requests, ['GET 4096', 'GET 4097']);
});

test('OpenCode async discovery hot paths (isRelevant, listPanelCatalog, resolveOpenCodeCaller) respect abort signal without Atomics.wait blocking', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-async-disc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const xdgState = path.join(root, 'xdg');
  const ocDir = path.join(xdgState, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const serviceFile = path.join(ocDir, 'service.json');

  // 1. Pre-aborted signals reject immediately in all three async entry points.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    opencodeProvider.isRelevant({ env: { XDG_STATE_HOME: xdgState } }, { signal: preAborted.signal }),
    { name: 'AbortError' },
  );
  await assert.rejects(
    opencodeProvider.listPanelCatalog({ config: { env: { XDG_STATE_HOME: xdgState } }, signal: preAborted.signal }),
    { name: 'AbortError' },
  );
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_aborted_pre' },
      env: { XDG_STATE_HOME: xdgState },
      opencodeClient: true,
      signal: preAborted.signal,
    }),
    { name: 'AbortError' },
  );

  // 2. Freshly written incomplete JSON triggers async retry (~250ms); verify event loop timers still fire AND abort interrupts cleanly!
  const testAsyncAbort = async runWithSignal => {
    fs.writeFileSync(serviceFile, '{');
    const ac = new AbortController();
    let timerFired = false;
    const tick = setTimeout(() => {
      timerFired = true;
      ac.abort();
    }, 35);
    t.after(() => clearTimeout(tick));
    await assert.rejects(runWithSignal(ac.signal), { name: 'AbortError' });
    assert.equal(timerFired, true, 'event loop timer must fire during async service.json retry (no Atomics.wait stall)');
  };

  await testAsyncAbort(signal => opencodeProvider.isRelevant({ env: { XDG_STATE_HOME: xdgState } }, { signal }));
  await testAsyncAbort(signal => opencodeProvider.listPanelCatalog({ config: { env: { XDG_STATE_HOME: xdgState } }, signal }));
  await testAsyncAbort(signal => resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_aborted_mid' },
    env: { XDG_STATE_HOME: xdgState },
    opencodeClient: true,
    signal,
  }));
});

test('R9 [C6 P1-4]: resolveOpenCodeCaller refreshes disk discovery once when a new channel registers between initial discovery and 404', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r9-caller-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ocDir = path.join(root, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(ocDir, 0o700);

  let defaultHits = 0;
  let betaHits = 0;
  let betaChild = false;
  let triggerWrite = null;

  const listen = handler => new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      handler(req, res);
    });
    server.on('connection', s => {
      sockets.add(s);
      s.on('error', () => {});
      s.once('close', () => sockets.delete(s));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      t.after(async () => {
        for (const s of sockets) s.destroy();
        if (server.listening) await new Promise(done => server.close(done));
      });
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });

  const defaultUrl = await listen((req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
      return;
    }
    if (req.url.startsWith('/api/session/')) {
      defaultHits++;
      if (triggerWrite) {
        const fn = triggerWrite;
        triggerWrite = null;
        fn();
      }
      res.writeHead(404).end();
      return;
    }
    res.writeHead(404).end();
  });

  const betaUrl = await listen((req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
      return;
    }
    if (req.url === '/api/session/ses_late_caller') {
      betaHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'ses_late_caller', ...(betaChild ? { parentID: 'ses_root' } : {}) } }));
      return;
    }
    res.writeHead(404).end();
  });

  fs.writeFileSync(path.join(ocDir, 'service.json'), JSON.stringify({
    url: defaultUrl, pid: process.pid, version: '2.5.0',
  }), { mode: 0o600 });
  const registerBeta = () => fs.writeFileSync(path.join(ocDir, 'service-beta.json'), JSON.stringify({
    url: betaUrl, pid: process.pid, version: '2.5.0',
  }), { mode: 0o600 });

  // 1. Initial discovery in resolveOpenCodeCaller sees only service.json; service-beta.json appears during 404 -> retry finds caller!
  triggerWrite = registerBeta;
  const verified = await resolveOpenCodeCaller({
    env: { XDG_STATE_HOME: root },
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_late_caller' },
  });
  assert.deepEqual(verified, { kind: 'opencode', sessionId: 'ses_late_caller', standalone: false });
  assert.equal(betaHits, 1);

  // 2. Same scenario for a subagent on the newly registered channel -> still refuses with access_denied!
  fs.unlinkSync(path.join(ocDir, 'service-beta.json'));
  betaChild = true;
  triggerWrite = registerBeta;
  await assert.rejects(
    resolveOpenCodeCaller({
      env: { XDG_STATE_HOME: root },
      opencodeClient: true,
      metadata: { [OPENCODE_META_KEY]: 'ses_late_caller' },
    }),
    err => err.reason === 'access_denied',
  );

  // 3. Genuine non-existent caller with unchanged disk registrations -> zero extra HTTP retries, throws caller_invalid.
  defaultHits = 0;
  await assert.rejects(
    resolveOpenCodeCaller({
      env: { XDG_STATE_HOME: root },
      opencodeClient: true,
      metadata: { [OPENCODE_META_KEY]: 'ses_unknown_caller' },
    }),
    err => err.reason === 'caller_invalid',
  );
  assert.equal(defaultHits, 1, 'unchanged disk discovery must make zero extra HTTP requests');
});
