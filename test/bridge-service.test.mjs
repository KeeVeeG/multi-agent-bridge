import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { callPhaseOf, CallDeadlineError, deadlineOf, linkCallSignal, remainingMs, setCallPhase, startCall, throwIfStopped } from '../lib/call-time.mjs';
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
        platform: 'win32',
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
        platform: 'win32',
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
        platform: 'win32',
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
      platform: 'win32',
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

// ---------------------------------------------------------------------------
// [R13 C8 P2-1] bridgeDoctor binding outer signal vs strictly shorter sub-budgets
// ---------------------------------------------------------------------------

test('R13 C8-P2-1: bridgeDoctor links directly to binding outer signal without competing timers and propagates outer BRIDGE_DEADLINE', async t => {
  // 1. Binding outer deadline during caller phase propagates BRIDGE_DEADLINE (never swallowed as caller_unverified).
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 80 });
    let observedSignal = null;
    const origSetTimeout = globalThis.setTimeout;
    let competingTimers = 0;
    t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (Number.isFinite(delay) && delay < 1_000) competingTimers++;
      return origSetTimeout(fn, delay, ...rest);
    });
    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          opencodeClient: true,
          metadata: { [OPENCODE_META_KEY]: 'ses_outer_bind_1' },
          signal: outer.signal,
          env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
          doctorBudgets: { callerMs: 20_000, antigravityMs: 10_000, opencodeMs: 10_000 },
          opencode: {
            get({ signal }) {
              observedSignal = signal;
              return new Promise(() => {});
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline' && err?.phase === 'caller',
      );
      assert.notEqual(observedSignal, outer.signal, 'binding outer signal should be linked via linkCallSignal so doctorAbort cancels it cleanly');
      assert.equal(deadlineOf(observedSignal), deadlineOf(outer.signal));
      assert.equal(observedSignal?.aborted, true);
      assert.equal(competingTimers, 0, 'binding outer signal must not create a competing startCall timer');
    } finally {
      globalThis.setTimeout.mock?.restore();
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  // 1b. Strictly shorter caller sub-budget produces caller_unverified warning while outer signal stays alive.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 5_000 });
    let observedSignal = null;
    try {
      const report = await executeBridgeTool('bridge_doctor', {}, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent-registry'),
        opencodeClient: true,
        metadata: { [OPENCODE_META_KEY]: 'ses_sub_budget_1' },
        signal: outer.signal,
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        doctorBudgets: { callerMs: 35 },
        opencode: {
          get({ signal }) {
            observedSignal = signal;
            return new Promise(() => {});
          },
          probe: async () => ({ reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service is unavailable.' }),
        },
      });
      assert.notEqual(observedSignal, outer.signal, 'strictly shorter caller sub-budget creates a dedicated sub-signal');
      assert.ok(deadlineOf(observedSignal) < deadlineOf(outer.signal), 'strictly shorter caller sub-budget must have a strictly earlier deadline');
      assert.equal(observedSignal?.aborted, true);
      assert.equal(outer.signal.aborted, false);
      assert.deepEqual(report.issues.find(i => i.check === 'caller'), {
        check: 'caller', status: 'warning', reason: 'caller_unverified',
      });
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  // 2. Binding outer deadline during provider doctor phase propagates BRIDGE_DEADLINE (never swallowed as route_unverified).
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 80 });
    let agSignal = null;
    let ocSignal = null;
    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          parentPid: 2_147_483_647,
          signal: outer.signal,
          env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
          doctorBudgets: { callerMs: 20_000, antigravityMs: 10_000, opencodeMs: 10_000 },
          antigravity: {
            probe({ signal }) {
              agSignal = signal;
              return new Promise(() => {});
            },
          },
          opencode: {
            probe({ signal }) {
              ocSignal = signal;
              return new Promise(() => {});
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline',
      );
      assert.notEqual(agSignal, outer.signal, 'binding outer signal links through doctorAbort for Antigravity doctor');
      assert.notEqual(ocSignal, outer.signal, 'binding outer signal links through doctorAbort for OpenCode doctor');
      assert.equal(deadlineOf(agSignal), deadlineOf(outer.signal), 'binding outer signal must preserve outer deadline on Antigravity doctor without competing timer');
      assert.equal(deadlineOf(ocSignal), deadlineOf(outer.signal), 'binding outer signal must preserve outer deadline on OpenCode doctor without competing timer');
      assert.equal(agSignal?.aborted, true);
      assert.equal(ocSignal?.aborted, true);
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  // 3. Strictly shorter sub-budget stays isolated as warning while outer signal is still alive,
  //    and outer monotonic expiry still wins if outer deadline has elapsed.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 5_000 });
    let agSignal = null;
    try {
      const report = await executeBridgeTool('bridge_doctor', {}, {
        stateDir: fixture.stateDir,
        registryDir: path.join(fixture.root, 'absent-registry'),
        parentPid: 2_147_483_647,
        signal: outer.signal,
        env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
        doctorBudgets: { antigravityMs: 35 },
        antigravity: {
          probe({ signal }) {
            agSignal = signal;
            return new Promise(() => {});
          },
        },
      });
      assert.notEqual(agSignal, outer.signal, 'strictly shorter sub-budget creates a dedicated sub-signal');
      assert.ok(deadlineOf(agSignal) < deadlineOf(outer.signal), 'strictly shorter sub-budget must have a strictly earlier deadline');
      assert.equal(agSignal?.aborted, true);
      assert.equal(outer.signal.aborted, false);
      assert.deepEqual(report.issues.find(i => i.check === 'antigravity_host'), {
        check: 'antigravity_host', status: 'warning', reason: 'route_unverified',
      });
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  // 4. Strictly shorter sub-budget when outer signal expires monotonically before timer callbacks -> outer BRIDGE_DEADLINE wins.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const outer = startCall({ deadlineMs: 200 });
    let observedSubSignal = null;
    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          parentPid: 2_147_483_647,
          signal: outer.signal,
          env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
          doctorBudgets: { antigravityMs: 80 },
          antigravity: {
            probe({ signal }) {
              observedSubSignal = signal;
              // Advance monotonically past outer.signal's deadline before either timer callback runs.
              const waitMs = Math.max(1, Math.ceil(remainingMs(outer.signal)) + 10);
              Atomics.wait(sleepBuf, 0, 0, waitMs);
              throw Object.assign(new Error('sub-budget expired'), { code: 'BRIDGE_DEADLINE' });
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline',
      );
      assert.notEqual(observedSubSignal, outer.signal, 'subcase must exercise the strictly shorter sub-budget path');
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }
});

// ---------------------------------------------------------------------------
// [R13 C8 P2-2] codexUnused preserves Codex isolatedDoctorFailure diagnoses
// ---------------------------------------------------------------------------

test('R13 C8-P2-2: bridgeDoctor preserves Codex route_unverified and internal_error isolatedDoctorFailure diagnoses instead of dropping Codex as unused', async t => {
  const fixture = await nativeFixture(t);
  const emptyRegistry = path.join(fixture.root, 'empty-claude-reg');
  fs.mkdirSync(emptyRegistry, { recursive: true, mode: 0o700 });

  const oc = await startOpenCodeStub(t, { password: 'OC_R13_CODEX_UNUSED_PW' });
  const baseOcCtx = {
    stateDir: fixture.stateDir,
    registryDir: emptyRegistry,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: oc.sessionId },
  };
  const ocEnv = {
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
    MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
  };

  // 1. Codex isolatedDoctorFailure(timedOut=true -> route_unverified) is surfaced, not dropped to generic route_unavailable.
  {
    const keepAlive = setTimeout(() => {}, 5_000);
    const hangingSshSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      return child;
    };
    try {
      const report = await executeBridgeTool('bridge_doctor', {}, {
        ...baseOcCtx,
        platform: 'darwin',
        sshSpawn: hangingSshSpawn,
        doctorBudgets: { codexMs: 35 },
        env: {
          ...ocEnv,
          MULTI_AGENT_BRIDGE_SSH_HOST: 'codex-win-host',
        },
      });
      assert.equal(report.application, 'opencode');
      assert.equal(report.ready, false);
      assert.deepEqual(report.issues.find(i => i.check === 'codex_context'), {
        check: 'codex_context', status: 'warning', reason: 'route_unverified',
      });
      assert.equal(report.diagnosis?.reason, 'route_unverified', 'Codex isolated timeout diagnosis must not be dropped as unused');
      assert.match(report.diagnosis?.next_action ?? '', /Codex/i);
    } finally {
      clearTimeout(keepAlive);
    }
  }

  // 2. Codex isolatedDoctorFailure(timedOut=false -> internal_error) is surfaced, not dropped to generic route_unavailable.
  {
    const crashingDesktop = {};
    Object.defineProperty(crashingDesktop, 'connectMs', {
      enumerable: true,
      get() {
        throw new Error('private codex doctor internal crash');
      },
    });
    const report = await executeBridgeTool('bridge_doctor', {}, {
      ...baseOcCtx,
      platform: 'win32',
      desktop: crashingDesktop,
      env: ocEnv,
    });
    assert.equal(report.application, 'opencode');
    assert.equal(report.ready, false);
    assert.deepEqual(report.issues.find(i => i.check === 'codex_context'), {
      check: 'codex_context', status: 'fail', reason: 'internal_error',
    });
    assert.equal(report.diagnosis?.reason, 'internal_error', 'Codex isolated internal_error diagnosis must not be dropped as unused');
    assert.match(report.diagnosis?.next_action ?? '', /Codex/i);
    assert.doesNotMatch(JSON.stringify(report), /private codex doctor internal crash|OC_R13_CODEX_UNUSED_PW/);
  }
});

// ---------------------------------------------------------------------------
// [R13 C8 P2-3] doctorFact strips trailing '; retry...' from non-outbound lock warnings
// ---------------------------------------------------------------------------

test('R13 C8-P2-3: bridgeDoctor strips trailing "; retry..." clause from non-outbound transient lock warnings so check.detail stays facts-only', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(fixture.stateDir, 'state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'tok-r13' }), { mode: 0o600 });

  const lockFds = new Set();
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const origFstat = fs.fstatSync;
  t.mock.method(fs, 'openSync', (target, ...rest) => {
    const fd = origOpen(target, ...rest);
    if (path.resolve(String(target)) === path.resolve(lockPath)) lockFds.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    lockFds.delete(fd);
    return origClose(fd);
  });
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    const st = origFstat(fd, opts);
    if (lockFds.has(fd)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        mtimeNs: typeof st.mtimeNs === 'bigint' ? st.mtimeNs + 1n : st.mtimeNs,
      });
    }
    return st;
  });

  let report;
  try {
    report = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: path.join(fixture.root, 'absent-registry'),
      parentPid: 2_147_483_647,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
  } finally {
    t.mock.restoreAll();
  }

  const hostLock = report.checks.find(c => c.name === 'host_lock');
  assert.ok(hostLock, `expected host_lock warning check, got: ${JSON.stringify(report.checks)}`);
  assert.equal(hostLock.status, 'warning');
  assert.equal(hostLock.detail, 'The lock changed while it was inspected.');
  assert.doesNotMatch(hostLock.detail, /\bretry\b/i, 'non-outbound doctor check detail must contain zero repair verbs');
});

// ---------------------------------------------------------------------------
// [R14 C8 P2-1] linkCallSignal (timerless) + bridgeDoctor !sub sibling cancellation
// ---------------------------------------------------------------------------

test('R14 C8-P2-1: linkCallSignal preserves call metadata with zero timers and forwards parent/cancel aborts cleanly', t => {
  const outer = startCall({ deadlineMs: 5_000 });
  const cancel = new AbortController();
  const origSetTimeout = globalThis.setTimeout;
  const spy = t.mock.method(globalThis, 'setTimeout', (...args) => origSetTimeout(...args));
  try {
    setCallPhase(outer.signal, 'caller');
    const linked = linkCallSignal(outer.signal, cancel.signal);
    assert.equal(spy.mock.callCount(), 0, 'linkCallSignal must not schedule any setTimeout');
    assert.notEqual(linked.signal, outer.signal);
    assert.equal(deadlineOf(linked.signal), deadlineOf(outer.signal));
    assert.ok(Math.abs(remainingMs(linked.signal) - remainingMs(outer.signal)) < 5);
    assert.equal(callPhaseOf(linked.signal), 'caller');

    setCallPhase(linked.signal, 'route');
    assert.equal(callPhaseOf(outer.signal), 'route');
    assert.equal(callPhaseOf(linked.signal), 'route');

    // Cancel signal aborts linked signal immediately without aborting parent.
    const cancelReason = new CallDeadlineError(outer.signal);
    cancel.abort(cancelReason);
    assert.equal(linked.signal.aborted, true);
    assert.equal(linked.signal.reason, cancelReason);
    assert.equal(outer.signal.aborted, false);
    assert.throws(() => throwIfStopped(linked.signal), err => err?.code === 'BRIDGE_DEADLINE' && err?.phase === 'route');
    linked.dispose();

    // dispose() removes listeners so subsequent parent/cancel aborts do not abort the disposed signal.
    const cancel2 = new AbortController();
    const disposedLink = linkCallSignal(outer.signal, cancel2.signal);
    disposedLink.dispose();
    cancel2.abort();
    assert.equal(disposedLink.signal.aborted, false);

    // Already-aborted cancel signal aborts synchronously.
    const alreadyAborted = linkCallSignal(outer.signal, cancel2.signal);
    assert.equal(alreadyAborted.signal.aborted, true);
    alreadyAborted.dispose();

    // Parent abort forwards parent reason immediately.
    const cancel3 = new AbortController();
    const parentLink = linkCallSignal(outer.signal, cancel3.signal);
    const parentReason = new CallDeadlineError(outer.signal);
    outer.cancel(parentReason);
    assert.equal(parentLink.signal.aborted, true);
    assert.equal(parentLink.signal.reason, parentReason);
    parentLink.dispose();
  } finally {
    spy.mock.restore();
    outer.dispose();
  }
});

test('R14 C8-P2-1: monotonic outer deadline expiry during bridgeDoctor aborts !sub sibling probes and kills spawned sibling child processes immediately', async t => {
  // 1. Monotonic outer expiry in one !sub provider aborts hanging !sub Antigravity probe and kills spawned !sub SSH child BEFORE outer timer fires.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const outer = startCall({ deadlineMs: 250 });

    let sshSpawnCount = 0;
    const sshKilledSignals = [];
    let markSshStarted;
    const sshStarted = new Promise(resolve => { markSshStarted = resolve; });
    const hangingSshSpawn = () => {
      sshSpawnCount++;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = sig => {
        sshKilledSignals.push(sig ?? 'SIGTERM');
        return true;
      };
      markSshStarted();
      return child;
    };

    let agSignal = null;
    let agAbortCount = 0;
    let markAgStarted;
    const agStarted = new Promise(resolve => { markAgStarted = resolve; });
    let ocSignal = null;

    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          platform: 'darwin',
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          parentPid: 2_147_483_647,
          signal: outer.signal,
          sshSpawn: hangingSshSpawn,
          env: {
            MULTI_AGENT_BRIDGE_DAEMON: 'off',
            MULTI_AGENT_BRIDGE_SSH_HOST: 'codex-win-host',
          },
          doctorBudgets: {
            callerMs: 20_000,
            codexMs: 55_000,
            claudeMs: 55_000,
            antigravityMs: 10_000,
            opencodeMs: 10_000,
          },
          antigravity: {
            probe({ signal }) {
              agSignal = signal;
              signal.addEventListener('abort', () => { agAbortCount++; }, { once: true });
              markAgStarted();
              return new Promise(() => {});
            },
          },
          opencode: {
            async probe({ signal }) {
              ocSignal = signal;
              await Promise.all([sshStarted, agStarted]);
              // Advance monotonically past outer.signal's deadline before outer's setTimeout callback fires.
              const waitMs = Math.max(1, Math.ceil(remainingMs(outer.signal)) + 15);
              Atomics.wait(sleepBuf, 0, 0, waitMs);
              return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service is unavailable.' };
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline',
      );
      assert.equal(outer.signal.aborted, false, 'outer timer must not have fired yet; monotonic expiry + doctorAbort must drive cancellation');
      assert.equal(deadlineOf(agSignal), deadlineOf(outer.signal));
      assert.equal(deadlineOf(ocSignal), deadlineOf(outer.signal));
      assert.equal(agSignal?.aborted, true, '!sub sibling Antigravity probe must abort immediately when bridgeDoctor exits on monotonic outer deadline expiry');
      assert.equal(agSignal?.reason?.code, 'BRIDGE_DEADLINE');
      assert.equal(agAbortCount, 1);
      assert.equal(sshSpawnCount, 1);
      assert.ok(sshKilledSignals.includes('SIGTERM'), `expected spawned !sub SSH child to be killed immediately with SIGTERM, got: ${JSON.stringify(sshKilledSignals)}`);
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  // 2. !sub BRIDGE_DEADLINE in callerBudget or runProviderDoctor rethrows BRIDGE_DEADLINE cleanly instead of fabricating warnings.
  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 500 });
    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          opencodeClient: true,
          metadata: { [OPENCODE_META_KEY]: 'ses_sub_ms_caller' },
          signal: outer.signal,
          env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
          doctorBudgets: { callerMs: 20_000 },
          opencode: {
            get({ signal }) {
              return Promise.reject(new CallDeadlineError(signal));
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline' && err?.phase === 'caller',
      );
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }

  {
    const fixture = await nativeFixture(t);
    const keepAlive = setTimeout(() => {}, 5_000);
    const outer = startCall({ deadlineMs: 500 });
    const sshKilledSignals = [];
    let markSshStarted;
    const sshStarted = new Promise(resolve => { markSshStarted = resolve; });
    const hangingSshSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = sig => {
        sshKilledSignals.push(sig ?? 'SIGTERM');
        return true;
      };
      markSshStarted();
      return child;
    };
    try {
      await assert.rejects(
        executeBridgeTool('bridge_doctor', {}, {
          platform: 'darwin',
          stateDir: fixture.stateDir,
          registryDir: path.join(fixture.root, 'absent-registry'),
          parentPid: 2_147_483_647,
          signal: outer.signal,
          sshSpawn: hangingSshSpawn,
          env: {
            MULTI_AGENT_BRIDGE_DAEMON: 'off',
            MULTI_AGENT_BRIDGE_SSH_HOST: 'codex-win-host',
          },
          doctorBudgets: {
            callerMs: 20_000,
            codexMs: 55_000,
            claudeMs: 55_000,
            antigravityMs: 10_000,
            opencodeMs: 10_000,
          },
          antigravity: {
            async probe({ signal }) {
              await sshStarted;
              throw new CallDeadlineError(signal);
            },
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE' && err?.reason === 'deadline',
      );
      assert.ok(sshKilledSignals.includes('SIGTERM'), `expected !sub SSH sibling to be killed immediately when another !sub provider throws BRIDGE_DEADLINE, got: ${JSON.stringify(sshKilledSignals)}`);
    } finally {
      outer.dispose();
      clearTimeout(keepAlive);
    }
  }
});
