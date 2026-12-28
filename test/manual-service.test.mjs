import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { manualSend, retryManualNotice, testing as manualTesting } from '../lib/manual-service.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

async function startOpenCodeStub(t, { password = 'MANUAL_TEST_OC_PW', sessionId = 'ses_manual_1' } = {}) {
  const sockets = new Set();
  const prompts = [];
  const sessions = new Map([
    [sessionId, { id: sessionId, title: 'Manual OpenCode Target', directory: process.cwd(), time: { created: Date.now(), updated: Date.now() } }],
  ]);
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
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

async function mockCodexPipe(t, { rejectNotice = false } = {}) {
  const notices = [];
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools: rejectNotice ? [] : [messageTool] },
        }));
        return;
      }
      notices.push(message.params);
      socket.write(encodeFrame({
        jsonrpc: '2.0',
        id: message.id,
        result: { success: true, contentItems: [] },
      }));
    },
  });
  return { ...pipe, notices };
}

test('R12 C8-P2-1: owningCodexContext does not index env["undefined"] when CLAUDE_CODE_MESSAGING_SOCKET is absent on win32', async t => {
  t.after(() => manualTesting.receipts.clear());
  const fixture = await nativeFixture(t);
  const oc = await startOpenCodeStub(t);
  const codex = await mockCodexPipe(t);
  const owner = 'r12-owner-undef';

  const result = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'Hello from owner', message_id: 'r12-undef-key-1' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        undefined: 'poison-claude-socket-value',
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath,
        MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
        MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
      },
    },
  );

  assert.equal(result.delivery.status, 'submitted');
  assert.equal(result.notice_status, 'submitted');
  assert.equal(oc.prompts.length, 1);
  assert.equal(codex.notices.length, 1);
  assert.equal(codex.notices[0].threadId, owner);
});

test('R12 C8-P2-1: owningCodexContext resolves CODEX_APP_TOOLS_PIPE_PATH case-insensitively with last-key precedence on win32 for manualSend and retryManualNotice', async t => {
  t.after(() => manualTesting.receipts.clear());
  const fixture = await nativeFixture(t);
  const oc = await startOpenCodeStub(t);
  const codexFirst = await mockCodexPipe(t);
  const codexSecond = await mockCodexPipe(t);
  const codexBadSchema = await mockCodexPipe(t, { rejectNotice: true });
  const owner = 'r12-owner-case';
  const baseEnv = {
    MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
  };

  // 1. Lowercase codex_app_tools_pipe_path succeeds on win32.
  const lowerRes = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'Lowercase pipe', message_id: 'r12-case-lower' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: { ...baseEnv, codex_app_tools_pipe_path: codexFirst.pipePath },
    },
  );
  assert.equal(lowerRes.delivery.status, 'submitted');
  assert.equal(lowerRes.notice_status, 'submitted');
  assert.equal(codexFirst.notices.length, 1);

  // 2. Later mixed-case key overrides earlier uppercase CODEX_APP_TOOLS_PIPE_PATH.
  const overrideRes = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'Last key wins', message_id: 'r12-case-override' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        ...baseEnv,
        CODEX_APP_TOOLS_PIPE_PATH: codexFirst.pipePath,
        codex_app_tools_pipe_path: codexSecond.pipePath,
      },
    },
  );
  assert.equal(overrideRes.delivery.status, 'submitted');
  assert.equal(overrideRes.notice_status, 'submitted');
  assert.equal(codexFirst.notices.length, 1, 'earlier uppercase pipe must not receive notice');
  assert.equal(codexSecond.notices.length, 1, 'later lowercase pipe must receive notice');

  // 3. Empty later key clears earlier CODEX_APP_TOOLS_PIPE_PATH and fails closed.
  await assert.rejects(
    manualSend(
      { app: 'opencode', target_id: oc.sessionId, message: 'Cleared pipe', message_id: 'r12-case-cleared' },
      {
        platform: 'win32',
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          ...baseEnv,
          CODEX_APP_TOOLS_PIPE_PATH: codexFirst.pipePath,
          codex_app_tools_pipe_path: '',
        },
      },
    ),
    err => err.reason === 'caller_invalid' && /app-tools pipe/i.test(err.message),
  );

  // 4. retryManualNotice also resolves last-key codex_app_tools_pipe_path and ignores env["undefined"].
  const failedNotice = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'Retry via lower pipe', message_id: 'r12-case-retry' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: { ...baseEnv, CODEX_APP_TOOLS_PIPE_PATH: codexBadSchema.pipePath },
    },
  );
  assert.equal(failedNotice.delivery.status, 'submitted');
  assert.equal(failedNotice.notice_status, 'failed');
  assert.equal(failedNotice.notice_retryable, true);

  const retried = await retryManualNotice(
    { app: 'opencode', target_id: oc.sessionId, message_id: 'r12-case-retry' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        ...baseEnv,
        undefined: 'poison-claude-socket',
        CODEX_APP_TOOLS_PIPE_PATH: codexBadSchema.pipePath,
        codex_app_tools_pipe_path: codexSecond.pipePath,
      },
    },
  );
  assert.equal(retried.notice_status, 'submitted');
  assert.equal(codexSecond.notices.length, 2);
});

test('R12 C8-P2-1: owningCodexContext honors win32 case-insensitive CLAUDE_CODE_MESSAGING_SOCKET last-key overrides and POSIX case sensitivity', async t => {
  t.after(() => manualTesting.receipts.clear());
  const fixture = await nativeFixture(t);
  const oc = await startOpenCodeStub(t);
  const codex = await mockCodexPipe(t);
  const owner = 'r12-owner-claude-sock';
  const baseEnv = {
    MULTI_AGENT_BRIDGE_OPENCODE_URL: oc.url,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: oc.password,
  };

  // Lowercase claude_code_messaging_socket blocks manual sending on win32.
  await assert.rejects(
    manualSend(
      { app: 'opencode', target_id: oc.sessionId, message: 'Blocked', message_id: 'r12-claude-lower' },
      {
        platform: 'win32',
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          ...baseEnv,
          claude_code_messaging_socket: '\\\\.\\pipe\\claude-inbox',
          CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath,
        },
      },
    ),
    /Manual sending is available only from the owning Codex Desktop task/,
  );

  // Empty later lowercase override clears earlier uppercase CLAUDE_CODE_MESSAGING_SOCKET on win32.
  const clearedClaude = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'Allowed after clear', message_id: 'r12-claude-cleared' },
    {
      platform: 'win32',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        ...baseEnv,
        CLAUDE_CODE_MESSAGING_SOCKET: '\\\\.\\pipe\\claude-inbox',
        claude_code_messaging_socket: '',
        codex_app_tools_pipe_path: codex.pipePath,
      },
    },
  );
  assert.equal(clearedClaude.delivery.status, 'submitted');
  assert.equal(clearedClaude.notice_status, 'submitted');

  // POSIX (darwin) remains strictly case-sensitive for CODEX_APP_TOOLS_PIPE_PATH.
  await assert.rejects(
    manualSend(
      { app: 'opencode', target_id: oc.sessionId, message: 'POSIX lower pipe', message_id: 'r12-posix-lower' },
      {
        platform: 'darwin',
        stateDir: fixture.stateDir,
        metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
        env: {
          ...baseEnv,
          codex_app_tools_pipe_path: codex.pipePath,
        },
      },
    ),
    err => err.reason === 'caller_invalid' && /app-tools pipe/i.test(err.message),
  );

  // POSIX (darwin) ignores lowercase claude_code_messaging_socket when uppercase is absent.
  const darwinRes = await manualSend(
    { app: 'opencode', target_id: oc.sessionId, message: 'POSIX ignore lower claude', message_id: 'r12-posix-ignore' },
    {
      platform: 'darwin',
      stateDir: fixture.stateDir,
      metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
      env: {
        ...baseEnv,
        claude_code_messaging_socket: path.join(fixture.root, 'claude.sock'),
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath,
      },
    },
  );
  assert.equal(darwinRes.delivery.status, 'submitted');
  // On darwin manual owner notices are refused as unverified host, confirming owningCodexContext succeeded.
  assert.equal(darwinRes.notice_status, 'failed');
});
