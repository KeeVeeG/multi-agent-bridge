import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { readDiagnosticEvents, resetDiagnosticsCache } from '../lib/diagnostics.mjs';
import { manualLedgerPaths, manualRecordKey } from '../lib/manual-ledger.mjs';
import { testing as manualTesting } from '../lib/manual-service.mjs';
import { startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { OPENCODE_META_KEY } from '../lib/providers/opencode/caller.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

async function startOpenCodeStub(t, { password = 'BRIDGE_SVC_OC_PW', v1Mode = false, sessionId = 'ses_bridge_svc_1' } = {}) {
  const sockets = new Set();
  const prompts = [];
  const sessions = new Map([
    [sessionId, { id: sessionId, title: 'Bridge Service OpenCode Session', directory: process.cwd(), time: { created: Date.now(), updated: Date.now() } }],
  ]);
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/info') {
        if (v1Mode) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
        return;
      }
      if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/api/session/active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { sessionID: sessionId } }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/session?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [...sessions.values()], cursor: { next: null } }));
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(req.url);
      if (req.method === 'POST' && promptMatch) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        prompts.push({ sessionId: decodeURIComponent(promptMatch[1]), ...body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: body.id } }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/session/')) {
        const id = decodeURIComponent(req.url.slice('/api/session/'.length));
        const found = sessions.get(id);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: found }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    password,
    sessionId,
    prompts,
  };
}

async function startMockLs(t, { csrfToken = 'CSRF_BRIDGE_SVC_TOKEN', rejectStatus = null } = {}) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (rejectStatus) {
      res.writeHead(rejectStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found' }));
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return {
    lsAddress: `127.0.0.1:${server.address().port}`,
    csrfToken,
  };
}

// ---------------------------------------------------------------------------
// [C8 P2-2] settlement_failed logging at warn under default MULTI_AGENT_BRIDGE_LOG=warn
// ---------------------------------------------------------------------------

test('R12 C8-P2-2: executeBridgeTool logs settlement_failed for panel_send and panel_retry_notice at warn under default log level while keeping healthy calls quiet', async t => {
  t.after(() => {
    manualTesting.receipts.clear();
    resetDiagnosticsCache();
  });

  const oc = await startOpenCodeStub(t);
  const owner = 'r12-diag-owner';

  const makeCodex = async ({ onNotice, rejectSchema = false } = {}) => {
    const mode = { rejectSchema };
    const pipe = await mockPipe(t, {
      framed: true,
      onMessage(message, socket) {
        if (message.method === 'tools/list') {
          socket.write(encodeFrame({
            jsonrpc: '2.0',
            id: message.id,
            result: { tools: mode.rejectSchema ? [] : [messageTool] },
          }));
          return;
        }
        onNotice?.(message.params);
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [] },
        }));
      },
    });
    return { pipe, mode };
  };

  // 1. Control: healthy panel_send stays quiet (zero diagnostic disk writes) under default warn level.
  {
    const fixture = await nativeFixture(t);
    resetDiagnosticsCache();
    const { pipe } = await makeCodex();
    const res = await executeBridgeTool(
      'panel_send',
      { app: 'opencode', target_id: oc.sessionId, message: 'Healthy manual send', message_id: 'r12-diag-ok' },
      {
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          CODEX_APP_TOOLS_PIPE_PATH: pipe.pipePath,
          MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
          MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
        },
      },
    );
    assert.equal(res.outcome.delivered, true);
    assert.equal(res.notice_outcome.delivered, true);
    assert.equal(readDiagnosticEvents({ stateDir: fixture.stateDir }).length, 0, 'healthy panel_send must write zero diagnostic events under default warn level');
  }

  // 2. panel_send with notice_outcome.reason === 'settlement_failed' logs at warn under default warn level.
  {
    const fixture = await nativeFixture(t);
    resetDiagnosticsCache();
    let noticePosted = false;
    const { pipe } = await makeCodex({ onNotice: () => { noticePosted = true; } });
    const ledgerPaths = manualLedgerPaths(fixture.stateDir, owner, hash(owner), 'opencode', 'to_opencode');
    const origRename = fs.renameSync;
    let injected = false;
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (noticePosted && !injected && path.resolve(String(dst)) === path.resolve(ledgerPaths.file)) {
        injected = true;
        throw Object.assign(new Error('Simulated notice receipt failure'), { code: 'EIO' });
      }
      return origRename(src, dst);
    });

    const res = await executeBridgeTool(
      'panel_send',
      { app: 'opencode', target_id: oc.sessionId, message: 'Notice settlement fails', message_id: 'r12-diag-notice-settle' },
      {
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          CODEX_APP_TOOLS_PIPE_PATH: pipe.pipePath,
          MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
          MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
        },
      },
    );
    fs.renameSync.mock.restore();
    assert.equal(injected, true);
    assert.equal(res.outcome.delivered, true);
    assert.equal(res.notice_outcome.delivered, true);
    assert.equal(res.notice_outcome.reason, 'settlement_failed');

    const events = readDiagnosticEvents({ stateDir: fixture.stateDir });
    const callEvent = events.find(ev => ev.comp === 'service' && ev.op === 'panel_send' && ev.phase === 'finish');
    assert.ok(callEvent, `expected persisted panel_send warn event under default warn level, got: ${JSON.stringify(events)}`);
    assert.equal(callEvent.lvl, 'warn');
    assert.equal(callEvent.ok, true);
  }

  // 3. panel_send with primary outcome.reason === 'settlement_failed' logs at warn under default warn level.
  {
    const fixture = await nativeFixture(t);
    resetDiagnosticsCache();
    const { pipe } = await makeCodex();
    const ledgerPaths = manualLedgerPaths(fixture.stateDir, owner, hash(owner), 'opencode', 'to_opencode');
    const key = manualRecordKey('opencode', oc.sessionId, 'r12-diag-primary-settle');
    const origRename = fs.renameSync;
    let injected = false;
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (!injected && path.resolve(String(dst)) === path.resolve(ledgerPaths.file)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(src, 'utf8'));
          if (parsed.records?.[key]?.send_status === 'submitted') {
            injected = true;
            throw Object.assign(new Error('Simulated primary shadow settlement failure'), { code: 'EROFS' });
          }
        } catch (err) {
          if (err.code === 'EROFS') throw err;
        }
      }
      return origRename(src, dst);
    });

    const res = await executeBridgeTool(
      'panel_send',
      { app: 'opencode', target_id: oc.sessionId, message: 'Primary shadow settlement fails', message_id: 'r12-diag-primary-settle' },
      {
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          CODEX_APP_TOOLS_PIPE_PATH: pipe.pipePath,
          MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
          MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
        },
      },
    );
    fs.renameSync.mock.restore();
    assert.equal(injected, true);
    assert.equal(res.outcome.delivered, true);
    assert.equal(res.outcome.reason, 'settlement_failed');

    const events = readDiagnosticEvents({ stateDir: fixture.stateDir });
    const callEvent = events.find(ev => ev.comp === 'service' && ev.op === 'panel_send' && ev.phase === 'finish');
    assert.ok(callEvent, `expected persisted panel_send warn event, got: ${JSON.stringify(events)}`);
    assert.equal(callEvent.lvl, 'warn');
    assert.equal(callEvent.reason, 'settlement_failed');
  }

  // 4. panel_retry_notice with notice_outcome.reason === 'settlement_failed' logs at warn under default warn level.
  {
    const fixture = await nativeFixture(t);
    resetDiagnosticsCache();
    let retryNoticePosted = false;
    const { pipe, mode } = await makeCodex({
      rejectSchema: true,
      onNotice: () => { retryNoticePosted = true; },
    });
    const ctx = {
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        CODEX_APP_TOOLS_PIPE_PATH: pipe.pipePath,
        MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
        MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
      },
    };
    const first = await executeBridgeTool(
      'panel_send',
      { app: 'opencode', target_id: oc.sessionId, message: 'Retry settlement fails', message_id: 'r12-diag-retry-settle' },
      ctx,
    );
    assert.equal(first.notice_retryable, true);

    // Clear prior diagnostics so we observe only the panel_retry_notice call.
    fs.rmSync(path.join(fixture.stateDir, 'diagnostics'), { recursive: true, force: true });
    resetDiagnosticsCache();
    mode.rejectSchema = false;

    const ledgerPaths = manualLedgerPaths(fixture.stateDir, owner, hash(owner), 'opencode', 'to_opencode');
    const origRename = fs.renameSync;
    let injected = false;
    t.mock.method(fs, 'renameSync', (src, dst) => {
      if (retryNoticePosted && !injected && path.resolve(String(dst)) === path.resolve(ledgerPaths.file)) {
        injected = true;
        throw Object.assign(new Error('Simulated retry notice receipt failure'), { code: 'EIO' });
      }
      return origRename(src, dst);
    });

    const retried = await executeBridgeTool(
      'panel_retry_notice',
      { app: 'opencode', target_id: oc.sessionId, message_id: 'r12-diag-retry-settle' },
      ctx,
    );
    fs.renameSync.mock.restore();
    assert.equal(injected, true);
    assert.equal(retried.notice_outcome.delivered, true);
    assert.equal(retried.notice_outcome.reason, 'settlement_failed');

    const events = readDiagnosticEvents({ stateDir: fixture.stateDir });
    const retryEvent = events.find(ev => ev.comp === 'service' && ev.op === 'panel_retry_notice' && ev.phase === 'finish');
    assert.ok(retryEvent, `expected persisted panel_retry_notice warn event, got: ${JSON.stringify(events)}`);
    assert.equal(retryEvent.lvl, 'warn');
    assert.equal(retryEvent.ok, true);
    assert.equal(retryEvent.reason, 'settlement_failed');
  }
});

// ---------------------------------------------------------------------------
// [C8 P2-3] bridgeDoctor peer diagnosis surfacing for healthy Antigravity & OpenCode callers
// ---------------------------------------------------------------------------

test('R12 C8-P2-3: healthy Antigravity caller surfaces broken Claude and OpenCode diagnoses before generic route_unavailable', async t => {
  const fixture = await nativeFixture(t);
  const emptyRegistry = path.join(fixture.root, 'empty-claude-reg');
  fs.mkdirSync(emptyRegistry, { recursive: true, mode: 0o700 });
  // A regular file as registryDir triggers Claude registry state_unavailable cross-platform.
  const brokenRegistryFile = path.join(fixture.root, 'not-a-dir-registry');
  fs.writeFileSync(brokenRegistryFile, 'not a directory');

  const ls = await startMockLs(t, { csrfToken: 'AG_DOC_CSRF_SECRET' });
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken: ls.csrfToken,
    env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath },
  });
  t.after(() => host.close());

  const baseAgCtx = {
    stateDir: fixture.stateDir,
    antigravityClient: true,
    metadata: { 'com.google.antigravity/conversationId': 'conv-ag-healthy-1' },
  };

  // 1. Unused Codex + broken Claude registry -> surfaces claude.diagnosis (state_unavailable).
  const claudeBroken = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgCtx,
    registryDir: brokenRegistryFile,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off', MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath },
  });
  assert.equal(claudeBroken.application, 'antigravity');
  assert.equal(claudeBroken.ready, false);
  assert.equal(claudeBroken.diagnosis?.reason, 'state_unavailable');
  assert.match(claudeBroken.diagnosis?.next_action ?? '', /Claude session registry/i);
  assert.doesNotMatch(JSON.stringify(claudeBroken), /AG_DOC_CSRF_SECRET/);

  // 2. Unused Codex + unused Claude + broken OpenCode v1 -> surfaces opencode.diagnosis (protocol_incompatible).
  const ocV1 = await startOpenCodeStub(t, { v1Mode: true, password: 'OC_V1_SECRET_PASSWORD' });
  const ocBroken = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgCtx,
    registryDir: emptyRegistry,
    env: {
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
      MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: ocV1.url,
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: ocV1.password,
    },
  });
  assert.equal(ocBroken.application, 'antigravity');
  assert.equal(ocBroken.ready, false);
  assert.equal(ocBroken.diagnosis?.reason, 'protocol_incompatible');
  assert.match(ocBroken.diagnosis?.next_action ?? '', /OpenCode v2/i);
  assert.doesNotMatch(JSON.stringify(ocBroken), /OC_V1_SECRET_PASSWORD|AG_DOC_CSRF_SECRET/);
});

test('R12 C8-P2-3: healthy OpenCode caller surfaces Codex, Claude, and Antigravity diagnoses in priority order and falls back to multi-peer route_unavailable', async t => {
  const fixture = await nativeFixture(t);
  const emptyRegistry = path.join(fixture.root, 'empty-claude-reg');
  fs.mkdirSync(emptyRegistry, { recursive: true, mode: 0o700 });
  const brokenRegistryFile = path.join(fixture.root, 'not-a-dir-registry');
  fs.writeFileSync(brokenRegistryFile, 'not a directory');

  const oc = await startOpenCodeStub(t, { password: 'OC_CALLER_SECRET_PW' });
  const baseOcCtx = {
    stateDir: fixture.stateDir,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: oc.sessionId },
  };
  const ocEnv = {
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
    MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
  };

  // 1. Unused Codex + broken Claude registry -> surfaces claude.diagnosis (state_unavailable).
  const claudeBroken = await executeBridgeTool('bridge_doctor', {}, {
    ...baseOcCtx,
    registryDir: brokenRegistryFile,
    env: ocEnv,
  });
  assert.equal(claudeBroken.application, 'opencode');
  assert.equal(claudeBroken.ready, false);
  assert.equal(claudeBroken.diagnosis?.reason, 'state_unavailable');
  assert.match(claudeBroken.diagnosis?.next_action ?? '', /Claude session registry/i);

  // 2. Unused Codex + unused Claude + broken Antigravity (401 access_denied) -> surfaces antigravity.diagnosis.
  const deniedLs = await startMockLs(t, { rejectStatus: 401 });
  const agBroken = await executeBridgeTool('bridge_doctor', {}, {
    ...baseOcCtx,
    registryDir: emptyRegistry,
    env: {
      ...ocEnv,
      ANTIGRAVITY_LS_ADDRESS: deniedLs.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'STALE_CSRF_SECRET_VALUE',
    },
  });
  assert.equal(agBroken.application, 'opencode');
  assert.equal(agBroken.ready, false);
  assert.equal(agBroken.diagnosis?.reason, 'access_denied');
  assert.match(agBroken.diagnosis?.next_action ?? '', /Antigravity/i);
  assert.doesNotMatch(JSON.stringify(agBroken), /STALE_CSRF_SECRET_VALUE|OC_CALLER_SECRET_PW/);

  // 3. Active broken Codex (darwin SSH auth denied) takes precedence over broken Claude and Antigravity.
  const deniedSshSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      child.stderr.end('Permission denied (publickey).\n');
      child.stderr.once('end', () => child.emit('close', 255));
    });
    return child;
  };
  const codexFirst = await executeBridgeTool('bridge_doctor', {}, {
    ...baseOcCtx,
    platform: 'darwin',
    registryDir: brokenRegistryFile,
    sshSpawn: deniedSshSpawn,
    env: {
      ...ocEnv,
      MULTI_AGENT_BRIDGE_SSH_HOST: 'codex-win-host',
      ANTIGRAVITY_LS_ADDRESS: deniedLs.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'STALE_CSRF_SECRET_VALUE',
    },
  });
  assert.equal(codexFirst.application, 'opencode');
  assert.equal(codexFirst.ready, false);
  assert.equal(codexFirst.diagnosis?.reason, 'ssh_auth_denied');

  // 4. All other peers unused/irrelevant -> generic route_unavailable with multi-peer guidance.
  const allUnused = await executeBridgeTool('bridge_doctor', {}, {
    ...baseOcCtx,
    registryDir: emptyRegistry,
    env: ocEnv,
  });
  assert.equal(allUnused.application, 'opencode');
  assert.equal(allUnused.ready, false);
  assert.equal(allUnused.diagnosis?.reason, 'route_unavailable');
  assert.match(
    allUnused.diagnosis?.next_action ?? '',
    /Start a live Claude Code, Codex, or Antigravity conversation so OpenCode has a reachable peer\./i,
  );
  assert.doesNotMatch(JSON.stringify(allUnused), /OC_CALLER_SECRET_PW/);
});
