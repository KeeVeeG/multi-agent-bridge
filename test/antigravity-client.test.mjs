import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveAntigravityExecutable } from '../lib/providers/antigravity/binary.mjs';
import {
  ANTIGRAVITY_PARTIAL_LIST_WARNING,
  ANTIGRAVITY_STALE_LIST_WARNING,
  backfillAntigravityDiskIndex,
  createAntigravityListState,
  discoverDiskCandidateIds,
  getAntigravityConversationDirect,
  listAntigravityConversationsDirect,
  normalizeAntigravityStatus,
  probeAntigravityLsHealth,
  sendAntigravityMessageDirect,
  validateLoopbackAddress,
} from '../lib/providers/antigravity/client.mjs';
import { listAntigravityConversations, startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { startCall } from '../lib/call-time.mjs';
import { readDiagnosticEvents, resetDiagnosticsCache, runWithDiagContext } from '../lib/diagnostics.mjs';
import { nativeFixture } from './native-helpers.mjs';

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));

async function mockConnectServer(t, handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const info = { method: req.method, url: req.url, headers: { ...req.headers }, rawBody, json };
      requests.push(info);
      try {
        await handler(info, req, res);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end(String(error));
      }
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
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) return;
    await new Promise(resolve => server.close(resolve));
  };
  t.after(close);
  const { port } = server.address();
  return { lsAddress: `127.0.0.1:${port}`, port, requests, close };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function mockUnimplementedSendServer(t) {
  return mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'unimplemented' }));
  });
}

test('validateLoopbackAddress accepts localhost, 127.0.0.1, and [::1] with valid ports and rejects all others', () => {
  assert.deepEqual(validateLoopbackAddress('localhost:8080'), { host: 'localhost', port: 8080, address: 'localhost:8080' });
  assert.deepEqual(validateLoopbackAddress('LOCALHOST:1'), { host: 'localhost', port: 1, address: 'localhost:1' });
  assert.deepEqual(validateLoopbackAddress('127.0.0.1:43210'), { host: '127.0.0.1', port: 43210, address: '127.0.0.1:43210' });
  assert.deepEqual(validateLoopbackAddress('[::1]:65535'), { host: '::1', port: 65535, address: '[::1]:65535' });

  const invalid = [
    '',
    null,
    undefined,
    1234,
    'example.com:8080',
    '0.0.0.0:8080',
    '192.168.1.10:8080',
    '127.0.0.2:8080',
    '::1:8080',
    'localhost:0',
    'localhost:65536',
    'localhost:99999',
    'localhost:-1',
    'localhost:abc',
    'localhost',
    'http://127.0.0.1:8080',
    'https://localhost:8080',
    '127.0.0.1:8080/path',
    'user:pass@127.0.0.1:8080',
    '127.0.0.1:8080?x=1',
    ' 127.0.0.1:8080',
    '127.0.0.1:8080\r\n',
    '127.0.0.1:8080\0',
  ];
  for (const addr of invalid) {
    assert.throws(
      () => validateLoopbackAddress(addr),
      err => err.reason === 'invalid_argument',
      `expected invalid_argument for ${JSON.stringify(addr)}`,
    );
  }
});

test('normalizeAntigravityStatus maps Connect runState values cleanly', () => {
  assert.equal(normalizeAntigravityStatus('RUN_STATE_IDLE'), 'idle');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_RUNNING'), 'running');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_CANCELLING'), 'cancelling');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_SOMETHING_NEW'), 'unknown');
  assert.equal(normalizeAntigravityStatus(undefined), 'unknown');
});

test('listAntigravityConversationsDirect and getAntigravityConversationDirect send Connect headers and normalize records', async t => {
  const token = 'csrf-secret-token-12345';
  const server = await mockConnectServer(t, (info, _req, res) => {
    assert.equal(info.method, 'POST');
    assert.equal(info.headers['connect-protocol-version'], '1');
    assert.equal(info.headers['x-antigravity-csrf-token'], token);
    assert.equal(info.headers['content-type'], 'application/json');

    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [
          {
            conversationId: 'conv-idle',
            annotations: { title: 'Idle\nTask\tOne', projectId: 'proj-a', archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
            updatedAt: '2026-12-06T01:00:00Z',
          },
          {
            conversationId: 'conv-running',
            state: { summary: 'Busy Summary', runState: 'RUN_STATE_RUNNING' },
            projectId: 'proj-b',
            updateTime: '2026-12-06T02:00:00Z',
          },
          {
            conversationId: 'conv-cancelling',
            title: 'Cancelling Task',
            runState: 'RUN_STATE_CANCELLING',
          },
          {
            conversationId: 'conv-weird',
            title: 'Future State',
            runState: 'RUN_STATE_FUTURE',
          },
          {
            conversationId: 'conv-archived',
            annotations: { title: 'Archived', archived: true },
            state: { runState: 'RUN_STATE_IDLE' },
          },
          { notAnId: true },
        ],
      }));
      return;
    }

    if (info.url === '/product.v1.ConversationService/GetConversation') {
      if (info.json.conversationId === 'conv-idle') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: 'conv-idle',
            annotations: { title: 'Idle Task One', archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
            projectId: 'proj-a',
            updatedAt: '2026-12-06T01:00:00Z',
          },
        }));
        return;
      }
      if (info.json.conversationId === 'conv-archived') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: 'conv-archived',
            annotations: { title: 'Archived', archived: true },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      if (info.json.conversationId === 'conv-mismatch') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: { conversationId: 'other-id', state: { runState: 'RUN_STATE_IDLE' } },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found', message: 'missing' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const listed = await listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 10 });
  assert.equal(server.requests[0].json.pageSize, 10);
  assert.equal(server.requests[0].json.includeArchived, false);
  assert.equal(listed.conversations.length, 4);
  assert.deepEqual(listed.conversations.map(c => [c.conversation_id, c.status, c.title]), [
    ['conv-idle', 'idle', 'Idle Task One'],
    ['conv-running', 'running', 'Busy Summary'],
    ['conv-cancelling', 'cancelling', 'Cancelling Task'],
    ['conv-weird', 'unknown', 'Future State'],
  ]);
  assert.equal(listed.warnings.length, 1);
  assert.match(listed.warnings[0], /malformed/i);

  const got = await getAntigravityConversationDirect({
    lsAddress: server.lsAddress,
    csrfToken: token,
    conversationId: 'conv-idle',
  });
  assert.equal(got.conversation_id, 'conv-idle');
  assert.equal(got.status, 'idle');
  assert.equal(got.archived, false);

  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-archived' }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-mismatch' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-404' }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 0 }),
    err => err.reason === 'invalid_argument',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 101 }),
    err => err.reason === 'invalid_argument',
  );
});

test('Connect RPC maps HTTP 401/403, 404/not_found, malformed JSON, >4 MiB, ECONNREFUSED, and AbortSignal', async t => {
  let mode = '401';
  let slowTimer = null;
  const server = await mockConnectServer(t, (_info, _req, res) => {
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
    } else if (mode === '403') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'permission_denied' }));
    } else if (mode === 'connect_not_found') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found', message: 'gone' }));
    } else if (mode === 'malformed_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{broken json');
    } else if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 0x61); // 'a'
      for (let i = 0; i < 66; i++) {
        if (res.destroyed) break;
        res.write(chunk);
      }
      res.end();
    } else if (mode === 'slow') {
      slowTimer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: [] }));
        }
      }, 15_000);
      slowTimer.unref?.();
    }
  });
  t.after(() => clearTimeout(slowTimer));

  mode = '401';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'access_denied',
  );

  mode = '403';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'access_denied',
  );

  mode = 'connect_not_found';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'target_unavailable',
  );

  mode = 'malformed_json';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  mode = 'oversized';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // In-flight AbortSignal cancellation.
  mode = 'slow';
  const controller = new AbortController();
  const pending = listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok',
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error('user cancelled')), 40);
  await assert.rejects(pending, err => err.code === 'ABORT_ERR' || err.reason === 'cancelled');

  // ECONNREFUSED after closing local server.
  const deadAddress = server.lsAddress;
  await server.close();
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: deadAddress, csrfToken: 'tok' }),
    err => err.reason === 'route_unavailable',
  );
});

test('sendAntigravityMessageDirect uses shell:false, preserves metacharacters, strips caller env, and confirms recipientId', async t => {
  const fixture = await nativeFixture(t);
  const fallbackServer = await mockUnimplementedSendServer(t);
  const logFile = path.join(fixture.root, 'cli.jsonl');
  const trickyBody = 'Hello & | > < ^ %PATH% $HOME "double" \'single\' `tick`\nLine 2 🦊';
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let observedShellOption = null;
  const spyExecFile = (command, args, options, callback) => {
    observedShellOption = options.shell;
    return execFile(command, args, options, callback);
  };

  const result = await sendAntigravityMessageDirect({
    lsAddress: fallbackServer.lsAddress,
    csrfToken: 'csrf-tok-abc',
    conversationId: 'conv-target-1',
    title: 'Bridge\nTitle',
    text: trickyBody,
    binary,
    env: {
      ...process.env,
      FAKE_ANTIGRAVITY_LOG_FILE: logFile,
      FAKE_ANTIGRAVITY_MODE: 'ok',
      ANTIGRAVITY_CONVERSATION_ID: 'caller-conv-must-strip',
      ANTIGRAVITY_PROJECT_ID: 'caller-proj-must-strip',
    },
    execFileImpl: spyExecFile,
  });

  assert.equal(observedShellOption, false);
  assert.deepEqual(result, { status: 'submitted', method: 'agentapi', recipientId: 'conv-target-1' });

  const calls = readJsonl(logFile);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, 'Bridge Title');
  assert.equal(calls[0].recipientId, 'conv-target-1');
  assert.equal(calls[0].content, trickyBody);
  assert.equal(calls[0].lsAddress, fallbackServer.lsAddress);
  assert.equal(calls[0].csrfToken, 'csrf-tok-abc');
  assert.equal(calls[0].hasConversationIdEnv, false, 'ANTIGRAVITY_CONVERSATION_ID must be stripped');
  assert.equal(calls[0].hasProjectIdEnv, false, 'ANTIGRAVITY_PROJECT_ID must be stripped');
});

test('sendAntigravityMessageDirect distinguishes pre-spawn ENOENT and pre-delivery errors from post-spawn deliveryUnknown failures', async t => {
  const fixture = await nativeFixture(t);
  const fallbackServer = await mockUnimplementedSendServer(t);
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const baseEnv = { ...process.env };

  // 1. Pre-spawn ENOENT -> deliveryUnknown: false, route_unavailable.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary: { command: path.join(fixture.root, 'no-such-binary-xyz'), prefixArgs: ['agentapi'] },
      env: baseEnv,
    }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );

  // 2. Non-zero pre-delivery JSON error -> deliveryUnknown: false, request_rejected.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'pre_delivery_error' },
    }),
    err => err.reason === 'request_rejected' && err.deliveryUnknown === false,
  );

  // 3. Wrong recipientId mismatch -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'wrong_recipient' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 4. Malformed stdout -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'malformed' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 5. Non-zero opaque failure -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'opaque_error' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 6. Post-spawn abort during slow CLI execution -> deliveryUnknown: true, cancelled.
  const logFile = path.join(fixture.root, 'abort-cli.jsonl');
  const controller = new AbortController();
  const sending = sendAntigravityMessageDirect({
    lsAddress: fallbackServer.lsAddress,
    csrfToken: 'tok',
    conversationId: 'conv-1',
    text: 'hello slow',
    binary,
    env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'sleep', FAKE_ANTIGRAVITY_SLEEP_MS: '15000', FAKE_ANTIGRAVITY_LOG_FILE: logFile },
    signal: controller.signal,
  });
  // Wait until the fake CLI actually started and wrote its log line before aborting.
  const deadline = Date.now() + 10_000;
  while (readJsonl(logFile).length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(readJsonl(logFile).length, 1, 'fake CLI should have started before abort');
  controller.abort(new Error('cancel mid-send'));
  await assert.rejects(
    sending,
    err => err.deliveryUnknown === true && (err.reason === 'cancelled' || err.code === 'ABORT_ERR'),
  );
});

test('H3: getAntigravityConversationDirect rejects empty { conversation: {} } and non-object conversation shapes', async t => {
  let payload = {};
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  // Empty conversation object or empty top-level object with no identifying metadata -> target_unavailable
  for (const empty of [{ conversation: {} }, {}]) {
    payload = empty;
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-missing' }),
      err => err.reason === 'target_unavailable',
      `expected target_unavailable for ${JSON.stringify(empty)}`,
    );
  }

  // Non-object conversation envelope -> protocol_incompatible
  for (const bad of [{ conversation: 'bad' }, { conversation: null }, { conversation: [] }, { conversation: 42 }]) {
    payload = bad;
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-bad' }),
      err => err.reason === 'protocol_incompatible',
      `expected protocol_incompatible for ${JSON.stringify(bad)}`,
    );
  }
});

test('H6: ENAMETOOLONG and E2BIG spawn errors map to queued_message_too_long with deliveryUnknown: false', async t => {
  const fallbackServer = await mockUnimplementedSendServer(t);
  const binary = { command: process.execPath, prefixArgs: ['agentapi'] };

  // Async callback spawn errors
  for (const code of ['ENAMETOOLONG', 'E2BIG']) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: fallbackServer.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hello',
        binary,
        execFileImpl(_cmd, _args, _opts, cb) {
          const err = Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
          queueMicrotask(() => cb(err, '', ''));
          return { kill() {} };
        },
      }),
      err => err.reason === 'queued_message_too_long' && err.deliveryUnknown === false,
    );
  }

  // Synchronous throw spawn errors
  for (const code of ['ENAMETOOLONG', 'E2BIG']) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: fallbackServer.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hello',
        binary,
        execFileImpl() {
          throw Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
        },
      }),
      err => err.reason === 'queued_message_too_long' && err.deliveryUnknown === false,
    );
  }
});

test('2A-M6: HTTP 404 decodes JSON first so unimplemented, non-JSON, empty, and ListConversations 404 map to protocol_incompatible', async t => {
  let responseBody = '';
  let contentType = 'application/json';
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(404, { 'Content-Type': contentType });
    res.end(responseBody);
  });

  // 1. {"code":"unimplemented"} on HTTP 404 -> protocol_incompatible (both GetConversation and ListConversations).
  responseBody = JSON.stringify({ code: 'unimplemented', message: 'method not implemented' });
  contentType = 'application/json';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 2. Non-JSON 404 -> protocol_incompatible (both methods).
  responseBody = '404 page not found';
  contentType = 'text/plain';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 3. Empty 404 -> protocol_incompatible (both methods).
  responseBody = '';
  contentType = 'application/json';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 4. Bare JSON 404 {} (no Connect {"code":"not_found"}) -> protocol_incompatible for BOTH ListConversations and GetConversation.
  responseBody = '{}';
  contentType = 'application/json';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 5. GetConversation HTTP 404 with {"code":"not_found"} -> target_unavailable.
  responseBody = JSON.stringify({ code: 'not_found', message: 'conversation not found' });
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'target_unavailable' && err.rpcCode === 'not_found',
  );
});

test('Live Antigravity 2.0 ListConversations/GetConversation metadata.projectId and state.updateTime normalize and sort across surfaces', async t => {
  const tokenA = 'csrf-live-v2-surface-a';
  const tokenB = 'csrf-live-v2-surface-b';
  const liveConvNewer = {
    id: '517b0bb2-1e2b-4a4a-a78a-15f65183b21e',
    metadata: {
      createTime: '2026-12-06T22:02:50.498910600Z',
      projectId: '8a2e6489-aaaa-4bbb-8ccc-111111111111',
      rootConversationId: '517b0bb2-1e2b-4a4a-a78a-15f65183b21e',
    },
    annotations: { title: 'Antigravity Support Addition' },
    state: {
      summary: 'Adding Antigravity support',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-09T13:03:26.595962800Z',
    },
  };
  const liveConvCreateFallback = {
    id: '628c1cc3-2f3c-4b5b-989b-26076294c32f',
    metadata: {
      createTime: '2026-12-08T09:15:00.000000000Z',
      projectId: '9b3f7590-bbbb-4ccc-9ddd-222222222222',
    },
    annotations: { title: 'Created Only Conversation' },
    state: { runState: 'RUN_STATE_IDLE' },
  };
  const liveConvOlder = {
    id: '739d2dd4-304d-4c6c-a9ac-371873a5d430',
    metadata: {
      createTime: '2026-12-05T10:00:00Z',
      project_id: 'ac4086a1-cccc-4ddd-aeee-333333333333',
    },
    annotations: { title: 'Older Surface Conversation' },
    state: {
      runState: 'RUN_STATE_IDLE',
      update_time: '2026-12-07T18:30:00.000000000Z',
    },
  };

  const serverA = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({ conversations: [liveConvOlder, liveConvCreateFallback] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      const target = info.json.conversationId === liveConvCreateFallback.id ? liveConvCreateFallback : liveConvOlder;
      res.end(JSON.stringify({ conversation: target }));
      return;
    }
    res.end('{}');
  });
  const serverB = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({ conversations: [liveConvNewer] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      res.end(JSON.stringify({ conversation: liveConvNewer }));
      return;
    }
    res.end('{}');
  });

  const directA = await listAntigravityConversationsDirect({ lsAddress: serverA.lsAddress, csrfToken: tokenA, limit: 10 });
  assert.deepEqual(directA.conversations, [
    {
      conversation_id: liveConvOlder.id,
      title: 'Older Surface Conversation',
      status: 'idle',
      project_id: 'ac4086a1-cccc-4ddd-aeee-333333333333',
      updated_at: '2026-12-07T18:30:00.000000000Z',
    },
    {
      conversation_id: liveConvCreateFallback.id,
      title: 'Created Only Conversation',
      status: 'idle',
      project_id: '9b3f7590-bbbb-4ccc-9ddd-222222222222',
      updated_at: '2026-12-08T09:15:00.000000000Z',
    },
  ]);

  const gotNewer = await getAntigravityConversationDirect({
    lsAddress: serverB.lsAddress,
    csrfToken: tokenB,
    conversationId: liveConvNewer.id,
  });
  assert.equal(gotNewer.project_id, '8a2e6489-aaaa-4bbb-8ccc-111111111111');
  assert.equal(gotNewer.updated_at, '2026-12-09T13:03:26.595962800Z');
  assert.equal(gotNewer.status, 'running');

  // Multi-surface merge sorts strictly by state.updateTime (falling back to metadata.createTime).
  const fixture = await nativeFixture(t);
  const hostA = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: serverA.lsAddress, csrfToken: tokenA, env: {} });
  t.after(() => hostA.close());
  const hostB = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: serverB.lsAddress, csrfToken: tokenB, env: {} });
  t.after(() => hostB.close());

  const merged = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 10 });
  assert.deepEqual(
    merged.conversations.map(c => [c.conversation_id, c.project_id, c.updated_at]),
    [
      [liveConvNewer.id, '8a2e6489-aaaa-4bbb-8ccc-111111111111', '2026-12-09T13:03:26.595962800Z'],
      [liveConvCreateFallback.id, '9b3f7590-bbbb-4ccc-9ddd-222222222222', '2026-12-08T09:15:00.000000000Z'],
      [liveConvOlder.id, 'ac4086a1-cccc-4ddd-aeee-333333333333', '2026-12-07T18:30:00.000000000Z'],
    ],
  );
});

test('security M5: sendAntigravityMessageDirect scrubs OPENCODE_SERVER_PASSWORD and MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD from child env', async t => {
  const fallbackServer = await mockUnimplementedSendServer(t);
  let capturedEnv = null;
  const mockExecFile = (_command, _args, options, callback) => {
    capturedEnv = options.env;
    queueMicrotask(() => callback(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-scrub-1' } } }), ''));
    return { kill() {} };
  };

  const result = await sendAntigravityMessageDirect({
    lsAddress: fallbackServer.lsAddress,
    csrfToken: 'ag-csrf-secret',
    conversationId: 'conv-scrub-1',
    text: 'Hello scrubbed child',
    binary: { command: 'fake-agy', prefixArgs: ['agentapi'] },
    env: {
      PATH: 'C:\\Windows\\System32',
      OPENCODE_SERVER_PASSWORD: 'LEAK_OC_PASSWORD_1',
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: 'LEAK_OC_PASSWORD_2',
      opencode_server_password: 'LEAK_OC_PASSWORD_LOWER',
      ANTIGRAVITY_CONVERSATION_ID: 'strip-conv-id',
      ANTIGRAVITY_PROJECT_ID: 'strip-proj-id',
      SAFE_KEEP_VAR: 'kept',
    },
    execFileImpl: mockExecFile,
  });

  assert.equal(result.status, 'submitted');
  assert.ok(capturedEnv);
  assert.equal(capturedEnv.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(capturedEnv.MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD, undefined);
  assert.equal(capturedEnv.opencode_server_password, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_PROJECT_ID, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_LS_ADDRESS, fallbackServer.lsAddress);
  assert.equal(capturedEnv.ANTIGRAVITY_CSRF_TOKEN, 'ag-csrf-secret');
  assert.equal(capturedEnv.SAFE_KEEP_VAR, 'kept');
});

test('Wave 1B: sendAntigravityMessageDirect splits auth vs CLI pre-delivery errors (including CamelCase PermissionDenied) and scrubs all ANTIGRAVITY_*', async t => {
  const fallbackServer = await mockUnimplementedSendServer(t);
  const binary = { command: 'fake-agy', prefixArgs: ['agentapi'] };

  // Auth errors -> access_denied, deliveryUnknown: false
  for (const stderrText of [
    'rpc error: code = PermissionDenied desc = invalid csrf token',
    'error: permission_denied',
    'error: Unauthenticated request',
  ]) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: fallbackServer.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-auth-err',
        text: 'hello',
        binary,
        env: {},
        execFileImpl(_cmd, _args, _opts, cb) {
          queueMicrotask(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', stderrText));
          return { kill() {} };
        },
      }),
      err => err.reason === 'access_denied' && err.deliveryUnknown === false,
      `expected access_denied for ${stderrText}`,
    );
  }

  // Broadened pre-delivery CLI errors -> request_rejected, deliveryUnknown: false
  for (const [stdoutText, stderrText] of [
    [JSON.stringify({ error: 'InvalidArgument: bad payload' }), ''],
    ['', 'rpc error: code = NotFound desc = conversation missing'],
    ['', 'rpc error: code = FailedPrecondition desc = workspace closed'],
    ['', 'rpc error: code = Unimplemented desc = unknown method'],
    ['', 'Error: ANTIGRAVITY_CSRF_TOKEN not set'],
    ['', 'Usage: agy agentapi send-message <id> <text>'],
  ]) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: fallbackServer.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-cli-err',
        text: 'hello',
        binary,
        env: {},
        execFileImpl(_cmd, _args, _opts, cb) {
          queueMicrotask(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), stdoutText, stderrText));
          return { kill() {} };
        },
      }),
      err => err.reason === 'request_rejected' && err.deliveryUnknown === false,
      `expected request_rejected for ${stdoutText || stderrText}`,
    );
  }

  // Opaque error still stays delivery_unconfirmed with deliveryUnknown: true
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: fallbackServer.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-opaque',
      text: 'hello',
      binary,
      env: {},
      execFileImpl(_cmd, _args, _opts, cb) {
        queueMicrotask(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'socket hang up after write'));
        return { kill() {} };
      },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );
});

test('Wave 1B: subagents are filtered from listing while public GetConversation and ListConversations shapes stay unchanged', async t => {
  const token = 'csrf-subagent-filter';
  const server = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({
        conversations: [
          { id: 'root-1', annotations: { title: 'Root One' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T10:00:00Z' } },
          { id: 'sub-1', metadata: { parentConversationId: 'root-1' }, annotations: { title: 'Sub 1' }, state: { runState: 'RUN_STATE_IDLE' } },
          { id: 'sub-2', metadata: { parent_conversation_id: 'root-1' }, annotations: { title: 'Sub 2' }, state: { runState: 'RUN_STATE_IDLE' } },
          { id: 'sub-3', parentConversationId: 'root-1', annotations: { title: 'Sub 3' }, state: { runState: 'RUN_STATE_IDLE' } },
          { id: 'sub-4', parent_conversation_id: 'root-1', annotations: { title: 'Sub 4' }, state: { runState: 'RUN_STATE_IDLE' } },
          { id: 'arch-1', annotations: { title: 'Archived', archived: true }, state: { runState: 'RUN_STATE_IDLE' } },
        ],
      }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      res.end(JSON.stringify({
        conversation: {
          id: info.json.conversationId,
          metadata: info.json.conversationId === 'sub-1' ? { parentConversationId: 'root-1' } : {},
          annotations: { title: 'Direct Record' },
          state: { runState: 'RUN_STATE_RUNNING' },
        },
      }));
      return;
    }
    res.end('{}');
  });

  const listed = await listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 10 });
  assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['root-1']);
  assert.deepEqual(Object.keys(listed.conversations[0]).sort(), ['conversation_id', 'project_id', 'status', 'title', 'updated_at']);
  assert.equal('isSubagent' in listed.conversations[0], false);
  assert.equal('archived' in listed.conversations[0], false);

  const gotSub = await getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'sub-1' });
  assert.deepEqual(Object.keys(gotSub).sort(), ['archived', 'conversation_id', 'isSubagent', 'project_id', 'status', 'title', 'updated_at']);
  assert.equal(gotSub.archived, false);
  assert.equal(gotSub.isSubagent, true);

  const gotRoot = await getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'root-1' });
  assert.deepEqual(Object.keys(gotRoot).sort(), ['archived', 'conversation_id', 'project_id', 'status', 'title', 'updated_at']);
  assert.equal(gotRoot.archived, false);
  assert.equal('isSubagent' in gotRoot, false);
});

test('Wave 1B: discoverDiskCandidateIds never falls back to os.homedir(), validates paths/symlinks, deduplicates .db/.db-wal/.pb, and never opens files', async t => {
  const fixture = await nativeFixture(t);

  // 1. Empty env or unsafe UNC/relative paths -> zero candidates, NEVER reads os.homedir().
  assert.deepEqual(discoverDiskCandidateIds({ env: {} }), { explicitAppData: false, surfaces: [], candidates: [] });
  assert.deepEqual(
    discoverDiskCandidateIds({ env: { ANTIGRAVITY_APP_DATA_DIR: '\\\\evil\\share\\ag' }, platform: 'win32' }),
    { explicitAppData: false, surfaces: [], candidates: [] },
  );
  assert.deepEqual(
    discoverDiskCandidateIds({ env: { USERPROFILE: '.\\relative' }, platform: 'win32' }),
    { explicitAppData: false, surfaces: [], candidates: [] },
  );

  // 2. Valid ANTIGRAVITY_APP_DATA_DIR deduplicates .db/.db-wal/.pb case-insensitively by max mtimeMs, ignores junk/dirs/symlinks, never opens files.
  const appData = path.join(fixture.root, 'ag-data');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const idOld = '11111111-1111-4111-8111-111111111111';
  const idNew = '22222222-2222-4222-8222-222222222222';
  const idPb = '33333333-3333-4333-8333-333333333333';

  const oldDb = path.join(convDir, `${idOld}.db`);
  const newDb = path.join(convDir, `${idNew}.db`);
  const newWal = path.join(convDir, `${idNew.toUpperCase()}.db-wal`);
  const pbFile = path.join(convDir, `${idPb}.pb`);
  fs.writeFileSync(oldDb, 'not-a-db');
  fs.writeFileSync(newDb, 'not-a-db');
  fs.writeFileSync(newWal, 'wal-bytes');
  fs.writeFileSync(pbFile, 'pb-bytes');
  fs.writeFileSync(path.join(convDir, 'not-a-uuid.db'), 'ignore');
  fs.writeFileSync(path.join(convDir, `${idOld}.txt`), 'ignore');
  fs.mkdirSync(path.join(convDir, '44444444-4444-4444-8444-444444444444.db'));

  const baseSec = Math.floor(Date.now() / 1000) - 100;
  fs.utimesSync(oldDb, baseSec, baseSec + 10);
  fs.utimesSync(newDb, baseSec, baseSec + 5);
  fs.utimesSync(newWal, baseSec, baseSec + 30); // WAL is newest -> idNew wins over idPb and idOld!
  fs.utimesSync(pbFile, baseSec, baseSec + 20);

  // Symlinked directory must be rejected.
  const linkAppData = path.join(fixture.root, 'link-app-data');
  fs.mkdirSync(linkAppData, { recursive: true });
  fs.symlinkSync(convDir, path.join(linkAppData, 'conversations'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(
    discoverDiskCandidateIds({ env: { ANTIGRAVITY_APP_DATA_DIR: linkAppData } }).candidates,
    [],
    'symlinked conversations directory must be rejected',
  );

  // Spy on fs.openSync / fs.readFileSync to prove zero DB file reads occur.
  const openSpy = t.mock.method(fs, 'openSync', () => { throw new Error('must never open DB files'); });
  const readSpy = t.mock.method(fs, 'readFileSync', () => { throw new Error('must never read DB files'); });
  try {
    const discovered = discoverDiskCandidateIds({ env: { ANTIGRAVITY_APP_DATA_DIR: appData } });
    assert.equal(discovered.explicitAppData, true);
    assert.equal(discovered.surfaces.length, 1);
    assert.deepEqual(discovered.candidates.map(c => c.id), [idNew, idPb, idOld]);
    assert.equal(openSpy.mock.callCount(), 0);
    assert.equal(readSpy.mock.callCount(), 0);
  } finally {
    openSpy.mock.restore();
    readSpy.mock.restore();
  }
});

test('Wave 1B: Adaptive Rule A disk-ID discovery skips doomed ListConversations, bounds concurrency=2, caches subagents for 0 RPCs on rescan, and invalidates negative cache on mtime change', async t => {
  const fixture = await nativeFixture(t);
  const appData = path.join(fixture.root, 'rule-a-app');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const records = new Map();
  const rootIds = [];
  const subIds = [];
  const archivedId = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
  const missingId = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000002';

  const baseSec = Math.floor(Date.now() / 1000) - 500;
  // Create 35 UUID files (> 30 threshold -> Rule A): 3 roots, 30 subagents, 1 archived, 1 missing.
  for (let i = 0; i < 30; i++) {
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    subIds.push(id);
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, baseSec, baseSec + 100 + i);
    records.set(id, {
      id,
      metadata: { parentConversationId: '11111111-1111-4111-8111-000000000001' },
      annotations: { title: `Subagent ${i}` },
      state: { runState: 'RUN_STATE_IDLE', updateTime: `2026-12-10T00:${String(i).padStart(2, '0')}:00Z` },
    });
  }
  for (let i = 0; i < 3; i++) {
    const id = `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`;
    rootIds.push(id);
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, baseSec, baseSec + 200 + i);
    records.set(id, {
      id,
      annotations: { title: `Root ${i + 1}` },
      state: { runState: i === 2 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', updateTime: `2026-12-10T1${i}:00:00Z` },
    });
  }
  const archFile = path.join(convDir, `${archivedId}.db`);
  fs.writeFileSync(archFile, '');
  fs.utimesSync(archFile, baseSec, baseSec + 150);
  records.set(archivedId, {
    id: archivedId,
    annotations: { title: 'Archived Chat', archived: true },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  const missingFile = path.join(convDir, `${missingId}.db`);
  fs.writeFileSync(missingFile, '');
  fs.utimesSync(missingFile, baseSec, baseSec + 140);

  let listCalls = 0;
  let inFlightGets = 0;
  let maxConcurrentGets = 0;
  const getCalls = [];
  const server = await mockConnectServer(t, async (info, _req, res) => {
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      listCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      inFlightGets++;
      maxConcurrentGets = Math.max(maxConcurrentGets, inFlightGets);
      getCalls.push(info.json.conversationId);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlightGets--;
      const found = records.get(info.json.conversationId);
      if (!found) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: found }));
      return;
    }
    res.writeHead(404).end('{}');
  });

  const listState = createAntigravityListState();
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData };

  // Pass 1 (cold cache): 0 ListConversations calls, concurrency strictly <= 2, finds all 3 roots sorted newest-first!
  const pass1 = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-a',
    limit: 20,
    env,
    listState,
  });
  assert.equal(listCalls, 0, 'Rule A must skip ListConversations when >30 files exist and LS owns dir');
  assert.ok(maxConcurrentGets <= 2, `default concurrency must be <= 2, saw ${maxConcurrentGets}`);
  assert.deepEqual(pass1.conversations.map(c => c.conversation_id), [rootIds[2], rootIds[1], rootIds[0]]);
  assert.equal(listState.subagentIds.size, 30);
  assert.equal(listState.archivedCache.has(archivedId), true);
  assert.equal(listState.notFoundCache.has(missingId), true);
  assert.equal(listState.boundConversationsDir, convDir);

  // Pass 2 (warm cache): mutate root 1 title + status; subagents/archived/notFound take 0 RPCs, roots stay 100% live!
  records.get(rootIds[0]).annotations.title = 'Root 1 Updated Live';
  records.get(rootIds[0]).state.runState = 'RUN_STATE_RUNNING';
  getCalls.length = 0;

  const pass2 = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-a',
    limit: 20,
    env,
    listState,
  });
  assert.equal(listCalls, 0);
  assert.deepEqual(getCalls.sort(), [...rootIds].sort(), 'warm pass must make 0 RPCs for cached subagents/archived/notFound and only re-query live roots');
  assert.equal(pass2.conversations.find(c => c.conversation_id === rootIds[0])?.title, 'Root 1 Updated Live');
  assert.equal(pass2.conversations.find(c => c.conversation_id === rootIds[0])?.status, 'running');

  // Pass 3: unarchive archivedId AND bump its file mtime -> archivedCache invalidates immediately!
  records.get(archivedId).annotations.archived = false;
  records.get(archivedId).state.updateTime = '2026-12-10T23:00:00Z';
  fs.utimesSync(archFile, baseSec, baseSec + 400);
  getCalls.length = 0;

  const pass3 = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-a',
    limit: 20,
    env,
    listState,
  });
  assert.equal(getCalls.includes(archivedId), true, 'mtimeMs change must immediately invalidate archivedCache');
  assert.equal(pass3.conversations[0].conversation_id, archivedId);

  // Pass 4: waitForIdle pauses disk-scan RPCs until released.
  let releaseIdle;
  let paused = false;
  const idleGate = new Promise(resolve => { releaseIdle = resolve; });
  getCalls.length = 0;
  const waitingScan = listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-a',
    limit: 20,
    env,
    listState,
    waitForIdle: async () => { paused = true; await idleGate; },
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(paused, true, 'waitForIdle must be invoked before disk-scan RPCs');
  assert.equal(getCalls.length, 0, 'no GetConversation RPC may start while waitForIdle is pending');
  releaseIdle();
  const afterIdle = await waitingScan;
  assert.equal(afterIdle.conversations.length, 4);

  // Unowned dir fallback: when all 3 newest disk UUIDs return not_found, Rule A falls back to ListConversations!
  const unownedServer = await mockConnectServer(t, (info, _req, res) => {
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found' }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [{ id: 'other-ls-root', annotations: { title: 'From ListConversations' }, state: { runState: 'RUN_STATE_IDLE' } }],
      }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const unownedRes = await listAntigravityConversationsDirect({
    lsAddress: unownedServer.lsAddress,
    csrfToken: 'tok-unowned',
    limit: 10,
    env,
    listState: createAntigravityListState(),
  });
  assert.deepEqual(unownedRes.conversations.map(c => c.conversation_id), ['other-ls-root']);
  assert.equal(unownedServer.requests.filter(r => r.url.endsWith('/GetConversation')).length, 3);
  assert.equal(unownedServer.requests.filter(r => r.url.endsWith('/ListConversations')).length, 1);
});

test('Wave 1B: Rule B timeout trips preferDiskIndexUntil, binds owning surface dir, handles soft-stop partial + stale snapshot + fatal clear, and subagent-proof probeAntigravityLsHealth', async t => {
  const fixture = await nativeFixture(t);
  const fakeHome = path.join(fixture.root, 'fake-home');
  const appConvDir = path.join(fakeHome, '.gemini', 'antigravity', 'conversations');
  const ideConvDir = path.join(fakeHome, '.gemini', 'antigravity-ide', 'conversations');
  fs.mkdirSync(appConvDir, { recursive: true });
  fs.mkdirSync(ideConvDir, { recursive: true });

  // App dir has 3 UUIDs not owned by IDE LS; IDE dir has 2 owned roots.
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(appConvDir, `aaaaaaaa-0000-4000-8000-00000000000${i}.db`), '');
  }
  const ideRoot1 = 'cccccccc-0000-4000-8000-000000000001';
  const ideRoot2 = 'cccccccc-0000-4000-8000-000000000002';
  fs.writeFileSync(path.join(ideConvDir, `${ideRoot1}.db`), '');
  fs.writeFileSync(path.join(ideConvDir, `${ideRoot2}.db`), '');

  let mode = 'hang_list'; // hang ListConversations, answer GetConversation for IDE roots
  let listRequests = 0;
  let blockedCandidates = 0;
  const timers = new Set();
  const server = await mockConnectServer(t, (info, _req, res) => {
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    if (mode === 'html404') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html>404 Not Found</html>');
      return;
    }
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      listRequests++;
      if (mode === 'hang_list' || mode === 'hang_all') {
        const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      if (mode === 'partial' && info.json.conversationId.startsWith('dddddddd-')) {
        blockedCandidates++;
        return; // Stay pending until the client stops its scan.
      }
      if (mode === 'hang_all') {
        const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      const respond = () => {
        if (res.destroyed || res.writableEnded) return;
        const id = info.json.conversationId;
        if (id === ideRoot1 || id === ideRoot2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: {
              id,
              annotations: { title: id === ideRoot1 ? 'IDE One' : 'IDE Two' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: id === ideRoot1 ? '2026-12-10T01:00:00Z' : '2026-12-10T02:00:00Z' },
            },
          }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
      };
      respond();
    }
  });
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  const listState = createAntigravityListState();
  const env = { USERPROFILE: fakeHome, HOME: fakeHome };

  // 1. Rule B: ListConversations times out at bounded probe -> trips preferDiskIndexUntil -> skips App dir (3x 404) -> binds IDE dir!
  const first = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-b',
    limit: 10,
    timeoutMs: 1_500,
    env,
    listState,
  });
  assert.equal(listRequests, 1);
  assert.ok(listState.preferDiskIndexUntil > performance.now(), 'preferDiskIndexUntil must trip after ListConversations timeout');
  assert.equal(listState.boundConversationsDir, ideConvDir);
  assert.deepEqual(first.conversations.map(c => c.conversation_id), [ideRoot2, ideRoot1]);
  assert.deepEqual(first.warnings, []);

  // 2. Subsequent call skips ListConversations completely (0 new ListConversations RPCs)!
  const second = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-b',
    limit: 10,
    timeoutMs: 1_500,
    env,
    listState,
  });
  assert.equal(listRequests, 1, 'subsequent call while preferDiskIndexUntil is active must skip ListConversations');
  assert.deepEqual(second.conversations.map(c => c.conversation_id), [ideRoot2, ideRoot1]);

  // 3. Stale snapshot fallback when GetConversation hangs completely (returns cached snapshot + ANTIGRAVITY_STALE_LIST_WARNING).
  mode = 'hang_all';
  const staleRes = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-b',
    limit: 1,
    timeoutMs: 350,
    env,
    listState,
  });
  assert.deepEqual(staleRes.conversations.map(c => c.conversation_id), [ideRoot2]);
  assert.deepEqual(staleRes.warnings, [ANTIGRAVITY_STALE_LIST_WARNING]);

  // 4. Fatal error (401 access_denied) clears lastSnapshot and propagates immediately!
  mode = '401';
  await assert.rejects(
    listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok-rule-b',
      limit: 10,
      timeoutMs: 1_000,
      env,
      listState,
    }),
    err => err.reason === 'access_denied',
  );
  assert.equal(listState.snapshotIfFresh(), null, 'fatal LS error must clear cached snapshot');

  // 5. Answer known roots immediately and stall on the first new disk ID.
  mode = 'partial';
  for (let i = 3; i <= 12; i++) {
    fs.writeFileSync(path.join(ideConvDir, `dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}.db`), '');
  }
  // Ensure ideRoot1 is newest on disk so it is discovered before soft-stop.
  const nowSec = Math.floor(Date.now() / 1000) + 10;
  fs.utimesSync(path.join(ideConvDir, `${ideRoot1}.db`), nowSec, nowSec);
  const partialRes = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-rule-b',
    limit: 10,
    timeoutMs: 400,
    env,
    listState,
    concurrency: 1,
  });
  assert.ok(partialRes.conversations.length >= 1, 'soft-stop should return partial roots found so far');
  assert.ok(blockedCandidates > 0, 'scan must reach a pending request before stopping');
  assert.deepEqual(partialRes.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING]);

  // 6. probeAntigravityLsHealth: survives hung ListConversations via GetConversation fallback; fails on 401 and HTML 404.
  mode = 'hang_list';
  const freshHealthState = createAntigravityListState();
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-rule-b', timeoutMs: 600, listState: freshHealthState }),
    true,
    'probeAntigravityLsHealth must succeed via GetConversation fallback when ListConversations hangs',
  );
  assert.ok(freshHealthState.preferDiskIndexUntil > performance.now());

  // Subsequent health probe goes straight to GetConversation (no ListConversations call).
  const beforeHealthListCalls = listRequests;
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-rule-b', timeoutMs: 600, listState: freshHealthState }),
    true,
  );
  assert.equal(listRequests, beforeHealthListCalls);

  mode = '401';
  await assert.rejects(
    probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-rule-b', timeoutMs: 600, listState: freshHealthState }),
    err => err.reason === 'access_denied',
  );

  mode = 'html404';
  await assert.rejects(
    probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-rule-b', timeoutMs: 600, listState: freshHealthState }),
    err => err.reason === 'protocol_incompatible',
  );
});

test('v2.1.1: knownRootIds-first, caller-hook seeding, foreground cap, timeoutBackoffCache, backfillAntigravityDiskIndex, and boundConversationsDir health persistence', async t => {
  const fixture = await nativeFixture(t);
  const appData = path.join(fixture.root, 'v211-app');
  const convDir = path.join(appData, 'conversations');
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });

  const baseSec = Math.floor(Date.now() / 1000) - 1000;
  const seededDeepRoot = '22222222-2222-4222-8222-000000000001';
  const unseededDeepRoot = '22222222-2222-4222-8222-000000000002';
  const stalledSubId = '33333333-3333-4333-8333-000000000001';
  const records = new Map();

  // Deep roots sit at the OLDEST disk mtimes behind 40 newer subagents.
  const writeDb = (id, mtimeSec) => {
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, mtimeSec, mtimeSec);
  };
  writeDb(unseededDeepRoot, baseSec + 1);
  writeDb(seededDeepRoot, baseSec + 2);
  records.set(seededDeepRoot, {
    id: seededDeepRoot,
    annotations: { title: 'Seeded Deep Root' },
    state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-17T02:00:00Z' },
  });
  records.set(unseededDeepRoot, {
    id: unseededDeepRoot,
    annotations: { title: 'Unseeded Deep Root' },
    state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T01:00:00Z' },
  });

  // 40 newer subagents (ranks 2..41) + 1 stalled subagent at rank 1 (newest disk file).
  const subIds = [];
  for (let i = 0; i < 40; i++) {
    const id = `44444444-4444-4444-8444-${String(i + 1).padStart(12, '0')}`;
    subIds.push(id);
    writeDb(id, baseSec + 100 + i);
    records.set(id, {
      id,
      metadata: { parentConversationId: seededDeepRoot },
      annotations: { title: `Sub ${i}` },
      state: { runState: 'RUN_STATE_IDLE' },
    });
  }
  writeDb(stalledSubId, baseSec + 500);

  // Write a caller-hook heartbeat file for seededDeepRoot (rank 42 on disk).
  fs.writeFileSync(
    path.join(callersDir, 'ses-0123456789abcdef.json'),
    JSON.stringify({ schemaVersion: 1, conversationId: seededDeepRoot, event: 'PreInvocation', recordedAt: Date.now() }),
  );

  const timers = new Set();
  const getCalls = [];
  let listCalls = 0;
  let stallSub = true;
  let perSubDelayMs = 45;

  const server = await mockConnectServer(t, async (info, _req, res) => {
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      listCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      const id = info.json.conversationId;
      getCalls.push(id);
      if (id === stalledSubId && stallSub) {
        const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      if (id !== seededDeepRoot && id !== unseededDeepRoot && perSubDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, perSubDelayMs));
      }
      if (res.destroyed || res.writableEnded) return;
      const found = records.get(id);
      if (!found) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: found }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  const listState = createAntigravityListState();
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData };

  // 1. Cold pass with caller seeding + tight foregroundCapMs: finds seededDeepRoot immediately
  //    (even behind 40 newer subagents!) and stops early instead of burning full 10s budget.
  //    Also make stalledSubId sit at rank 4 (after 3 fast ownership probes) so ownership binds fast.
  writeDb(stalledSubId, baseSec + 135);
  let pass1Metrics = null;
  const started = performance.now();
  const pass1 = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-v211',
    limit: 20,
    timeoutMs: 10_000,
    foregroundCapMs: 350,
    env,
    stateDir: fixture.stateDir,
    listState,
    concurrency: 1,
    onMetrics: metrics => { pass1Metrics = metrics; },
  });
  const elapsed1 = performance.now() - started;
  assert.equal(listCalls, 0);
  assert.ok(pass1.conversations.some(c => c.conversation_id === seededDeepRoot), 'caller-seeded deep root must be found immediately');
  assert.ok(elapsed1 < 6_000, `foregroundCapMs must stop early instead of burning full 10s budget (took ${Math.round(elapsed1)}ms)`);
  assert.equal(pass1Metrics?.hasMoreUncached, true);
  assert.deepEqual(pass1.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING]);

  // 2. Burst of 30 brand-new subagent files on disk: knownRootIds MUST be queried FIRST and NEVER dropped!
  for (let i = 0; i < 30; i++) {
    const id = `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`;
    writeDb(id, baseSec + 800 + i);
    records.set(id, {
      id,
      metadata: { parentConversationId: seededDeepRoot },
      annotations: { title: `Burst Sub ${i}` },
      state: { runState: 'RUN_STATE_IDLE' },
    });
  }
  getCalls.length = 0;
  const pass2 = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-v211',
    limit: 20,
    timeoutMs: 10_000,
    foregroundCapMs: 200,
    env,
    stateDir: fixture.stateDir,
    listState,
    concurrency: 1,
  });
  assert.equal(getCalls[0], seededDeepRoot, 'knownRootIds must be queried FIRST ahead of new subagent bursts');
  assert.ok(pass2.conversations.some(c => c.conversation_id === seededDeepRoot), 'known root must never be dropped on subagent burst');

  // 3. Stalled subagent enters timeoutBackoffCache on timeout and is skipped on the immediate next pass;
  //    consecutive timeouts bail out early (backedOff: true, remaining: 0) instead of looping forever.
  writeDb(stalledSubId, baseSec + 999);
  const stalledSub2 = '33333333-3333-4333-8333-000000000002';
  writeDb(stalledSub2, baseSec + 998);
  records.set(stalledSub2, {
    id: stalledSub2,
    metadata: { parentConversationId: seededDeepRoot },
    annotations: { title: 'Recovered Sub 2' },
    state: { runState: 'RUN_STATE_IDLE' },
  });
  assert.equal(stallSub, true);
  // Reset any Pass 1 backoff entry so Step 3 specifically exercises backfill's timeout -> timeoutBackoffCache transition.
  listState.timeoutBackoffCache.clear();
  // Make stalledSubId time out in backfill -> enters timeoutBackoffCache -> next pass skips it with 0 RPCs!
  const timedOutBackfill = await backfillAntigravityDiskIndex({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-v211',
    listState,
    maxProbes: 5,
    yieldMs: 0,
    maxConsecutiveTimeouts: 1,
  });
  assert.equal(timedOutBackfill.backedOff, true, 'consecutive timeouts must bail out early');
  assert.equal(timedOutBackfill.remaining, 0);
  assert.equal(listState.timeoutBackoffCache.has(stalledSubId), true, 'timed-out uncached candidate must enter timeoutBackoffCache');

  // Keep perSubDelayMs > 0 during foreground skip-check so plenty of uncached subagents remain for backfill below.
  getCalls.length = 0;
  await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-v211',
    limit: 20,
    timeoutMs: 10_000,
    foregroundCapMs: 120,
    env,
    stateDir: fixture.stateDir,
    listState,
    concurrency: 1,
  });
  assert.equal(getCalls.includes(stalledSubId), false, 'fresh timeoutBackoffCache entry must be skipped on the next pass');

  // Clear stall and per-subagent delay so backfill classifies every remaining file rapidly.
  perSubDelayMs = 0;
  stallSub = false;
  listState.timeoutBackoffCache.clear();
  records.set(stalledSubId, {
    id: stalledSubId,
    metadata: { parentConversationId: seededDeepRoot },
    annotations: { title: 'Recovered Sub' },
    state: { runState: 'RUN_STATE_IDLE' },
  });

  // Backfill classifies ALL remaining disk files sequentially while honoring waitForIdle before every RPC!
  let idleChecks = 0;
  let totalBackfillScanned = 0;
  let remaining = 1;
  const attemptedIds = new Set();
  while (remaining > 0) {
    const step = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'tok-v211',
      listState,
      attemptedIds,
      maxProbes: 40,
      yieldMs: 0,
      waitForIdle: async () => { idleChecks++; },
    });
    totalBackfillScanned += step.scanned;
    remaining = step.remaining;
  }
  assert.ok(totalBackfillScanned >= 10, `expected backfill to classify remaining uncached files, scanned ${totalBackfillScanned}`);
  assert.ok(idleChecks >= totalBackfillScanned, `backfill must invoke waitForIdle before scan chunks and each RPC (got ${idleChecks}, scanned ${totalBackfillScanned})`);
  assert.equal(listState.knownRootIds.has(unseededDeepRoot), true, 'backfill must discover deep unseeded root');
  assert.equal(listState.subagentIds.size, 72, 'backfill must classify all 40 + 30 + 2 subagents');

  // 4. Warm pass after backfill: queries ONLY the 2 live roots with 0 warnings!
  getCalls.length = 0;
  const warm = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-v211',
    limit: 20,
    env,
    stateDir: fixture.stateDir,
    listState,
  });
  assert.deepEqual(getCalls.sort(), [seededDeepRoot, unseededDeepRoot].sort());
  assert.deepEqual(warm.conversations.map(c => c.conversation_id), [seededDeepRoot, unseededDeepRoot]);
  assert.deepEqual(warm.warnings, []);

  // 5. probeAntigravityLsHealth stays on GetConversation when boundConversationsDir is set, even if preferDiskIndexUntil expired!
  listState.preferDiskIndexUntil = 0;
  const listBeforeHealth = listCalls;
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-v211', timeoutMs: 1_000, listState }),
    true,
  );
  assert.equal(listCalls, listBeforeHealth, 'boundConversationsDir must keep health probes on GetConversation without reverting to ListConversations');
});

test('R1-2/R1-3/R1-8: Connect 404 body dispatch, ECONNREFUSED direct route_unavailable, HTTP 400 wrote=false & bounded code, and probeViaGetConversation invalid_argument', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  let responseStatus = 404;
  let responseBody = '';
  let responseContentType = 'application/json';
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(responseStatus, { 'Content-Type': responseContentType });
    res.end(responseBody);
  });

  let cliSpawns = 0;
  const spyExecFile = (_cmd, args, _opts, cb) => {
    cliSpawns++;
    const recipientId = args.at(-2);
    queueMicrotask(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId } } }), ''));
    return { kill() {} };
  };
  const binary = { command: 'fake-agy', prefixArgs: ['agentapi'] };

  // R1-2: HTTP 404 with Connect JSON error codes dispatches directly without CLI fallback!
  responseStatus = 404;
  responseContentType = 'application/json';
  responseBody = JSON.stringify({ code: 'not_found', message: 'conversation not found' });
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-missing',
      text: 'hi',
      binary,
      execFileImpl: spyExecFile,
    }),
    err => err.reason === 'target_unavailable' && err.deliveryUnknown === false && err.notFound === true,
  );
  assert.equal(cliSpawns, 0, 'HTTP 404 {"code":"not_found"} must NOT fall back to CLI');

  for (const authCode of ['unauthenticated', 'permission_denied']) {
    responseBody = JSON.stringify({ code: authCode });
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hi',
        binary,
        execFileImpl: spyExecFile,
      }),
      err => err.reason === 'access_denied' && err.deliveryUnknown === false,
    );
  }
  for (const rejectCode of ['invalid_argument', 'failed_precondition']) {
    responseBody = JSON.stringify({ code: rejectCode });
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hi',
        binary,
        execFileImpl: spyExecFile,
      }),
      err => err.reason === 'request_rejected' && err.deliveryUnknown === false && err.message.includes(rejectCode),
    );
  }
  responseBody = JSON.stringify({ code: 'internal' });
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hi',
      binary,
      execFileImpl: spyExecFile,
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );
  assert.equal(cliSpawns, 0, 'non-unimplemented Connect codes on HTTP 404 must NEVER fall back to CLI');

  // HTTP 404/405/501 with empty body, non-JSON body, {}, or {"code":"unimplemented"} DO fall back to CLI!
  const fallbackCases = [
    [404, 'application/json', JSON.stringify({ code: 'unimplemented' })],
    [404, 'application/json', ''],
    [404, 'text/plain', '404 page not found'],
    [405, 'text/plain', 'Method Not Allowed'],
    [501, 'application/json', '[]'],
  ];
  for (const [idx, [status, ct, body]] of fallbackCases.entries()) {
    responseStatus = status;
    responseContentType = ct;
    responseBody = body;
    const res = await sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hi',
      binary,
      execFileImpl: spyExecFile,
    });
    assert.equal(res.method, 'agentapi');
    assert.equal(cliSpawns, idx + 1);
  }

  // R1-2: HTTP 400 invalid body sets wrote:false on diagnostic span AND overly long parsed.code (>40 chars) is NOT echoed!
  const spawnsBefore400 = cliSpawns;
  responseStatus = 400;
  responseContentType = 'application/json';
  const longCode = 'a'.repeat(60);
  responseBody = JSON.stringify({ code: longCode });
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hi',
      binary,
      execFileImpl: spyExecFile,
    }),
    err => err.reason === 'request_rejected' && err.deliveryUnknown === false && !err.message.includes(longCode),
  );

  for (const badBody of ['{broken-json', '[]', Buffer.from([0xff, 0xfe])]) {
    responseBody = badBody;
    await assert.rejects(
      runWithDiagContext({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_LOG: 'warn' },
        comp: 'antigravity',
        op: 'send',
        app: 'antigravity',
      }, () => sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hi',
        binary,
        execFileImpl: spyExecFile,
      })),
      err => err.reason === 'request_rejected' && err.deliveryUnknown === false,
    );
  }
  assert.equal(cliSpawns, spawnsBefore400);
  const invalid400Spans = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 50 })
    .filter(ev => ev.phase === 'ls_rpc' && ev.http_status === 400 && ev.detail === 'ls_invalid_json');
  assert.equal(invalid400Spans.length, 3);
  assert.ok(invalid400Spans.every(ev => ev.wrote === false), `expected wrote:false on HTTP 400 invalid-body spans; got ${JSON.stringify(invalid400Spans)}`);

  // R1-8: probeViaGetConversation treats Connect HTTP 400 invalid_argument as LS-reachable, never bare non-Connect HTTP 400!
  const healthState = createAntigravityListState();
  healthState.preferDiskIndexUntil = performance.now() + 60_000;
  responseStatus = 400;
  responseContentType = 'application/json';
  responseBody = JSON.stringify({ code: 'invalid_argument', message: 'invalid uuid' });
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok', listState: healthState }),
    true,
    'Connect HTTP 400 invalid_argument must confirm LS is reachable',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-bad' }),
    err => err.reason === 'request_rejected' && err.rpcCode === 'invalid_argument',
  );

  for (const [ct, body] of [
    ['application/json', '{}'],
    ['application/json', JSON.stringify({ error: 'bad request' })],
    ['application/json', JSON.stringify({ code: 'a'.repeat(50) })],
    ['text/plain', '400 Bad Request'],
  ]) {
    responseStatus = 400;
    responseContentType = ct;
    responseBody = body;
    await assert.rejects(
      probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok', listState: healthState }),
      err => err.reason === 'request_rejected' || err.reason === 'protocol_incompatible',
      `bare non-Connect HTTP 400 (${body}) must NOT be treated as LS-reachable`,
    );
  }

  // R1-3: ECONNREFUSED fails directly with route_unavailable (deliveryUnknown: false) and 0 CLI spawns!
  const deadAddress = server.lsAddress;
  await server.close();
  const spawnsBeforeDead = cliSpawns;
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: deadAddress,
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hi',
      binary,
      execFileImpl: spyExecFile,
    }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );
  assert.equal(cliSpawns, spawnsBeforeDead, 'ECONNREFUSED must fail directly without spawning CLI');
});

test('R2-6/R2-7/R2-9: win32 readEnvValue last-key override, scanDiskBackedConversations softStopAt during waitForIdle, and rounded integer budget_ms', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  // 1. R2-6: win32 readEnvValue honors last-key case-insensitive override (including empty-string clearing!).
  const dirA = path.join(fixture.root, 'app-data-a');
  const dirB = path.join(fixture.root, 'app-data-b');
  const homeA = path.join(fixture.root, 'home-a');
  const homeAConv = path.join(homeA, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(path.join(dirA, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dirB, 'conversations'), { recursive: true });
  fs.mkdirSync(homeAConv, { recursive: true });
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const idHome = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  fs.writeFileSync(path.join(dirA, 'conversations', `${idA}.pb`), '');
  fs.writeFileSync(path.join(dirB, 'conversations', `${idB}.pb`), '');
  fs.writeFileSync(path.join(homeAConv, `${idHome}.pb`), '');

  if (process.platform === 'win32') {
    const overridden = discoverDiskCandidateIds({
      env: { ANTIGRAVITY_APP_DATA_DIR: dirA, antigravity_app_data_dir: dirB },
      platform: 'win32',
    });
    assert.equal(overridden.explicitAppData, true);
    assert.deepEqual(overridden.candidates.map(c => c.id), [idB], 'last case-variant key must win on win32');

    const clearedToEmpty = discoverDiskCandidateIds({
      env: { ANTIGRAVITY_APP_DATA_DIR: dirA, antigravity_app_data_dir: '', USERPROFILE: homeA, userprofile: '' },
      platform: 'win32',
    });
    assert.equal(clearedToEmpty.explicitAppData, false);
    assert.deepEqual(clearedToEmpty.candidates, [], 'empty last case-variant key must clear earlier win32 value');

    const clearedAppDataFallsBackHome = discoverDiskCandidateIds({
      env: { ANTIGRAVITY_APP_DATA_DIR: dirA, antigravity_app_data_dir: '   ', USERPROFILE: homeA },
      platform: 'win32',
    });
    assert.equal(clearedAppDataFallsBackHome.explicitAppData, false);
    assert.deepEqual(clearedAppDataFallsBackHome.candidates.map(c => c.id), [idHome]);
  } else {
    // On POSIX hosts, fixture.root is not a Windows drive path; verify win32 last-key parsing
    // with synthetic Windows drive paths and POSIX exact-case behavior with real directories.
    const winDirA = 'C:\\ag-r2-6\\app-data-a';
    const winDirB = 'C:\\ag-r2-6\\app-data-b';
    const winHomeA = 'C:\\ag-r2-6\\home-a';
    assert.equal(
      discoverDiskCandidateIds({
        env: { ANTIGRAVITY_APP_DATA_DIR: winDirA, antigravity_app_data_dir: winDirB },
        platform: 'win32',
      }).explicitAppData,
      true,
      'last case-variant key must win on win32',
    );
    assert.equal(
      discoverDiskCandidateIds({
        env: { ANTIGRAVITY_APP_DATA_DIR: winDirA, antigravity_app_data_dir: '', USERPROFILE: winHomeA, userprofile: '' },
        platform: 'win32',
      }).explicitAppData,
      false,
      'empty last case-variant key must clear earlier win32 value',
    );
    assert.equal(
      discoverDiskCandidateIds({
        env: { ANTIGRAVITY_APP_DATA_DIR: winDirA, antigravity_app_data_dir: '   ', USERPROFILE: winHomeA },
        platform: 'win32',
      }).explicitAppData,
      false,
    );
    const posixDisc = discoverDiskCandidateIds({
      env: { ANTIGRAVITY_APP_DATA_DIR: dirA, antigravity_app_data_dir: dirB },
      platform: process.platform,
    });
    assert.equal(posixDisc.explicitAppData, true);
    assert.deepEqual(posixDisc.candidates.map(c => c.id), [idA]);
  }

  // 2. R2-7: scanDiskBackedConversations honors softStopAt while awaiting waitForIdle (both worker loop and ownership probe).
  const scanAppData = path.join(fixture.root, 'scan-softstop-data');
  const scanConvDir = path.join(scanAppData, 'conversations');
  fs.mkdirSync(scanConvDir, { recursive: true });
  const rootId = '11111111-1111-4111-8111-111111111111';
  const subIds = [];
  const baseMtimeSec = Math.floor(Date.now() / 1000);
  const rootFile = path.join(scanConvDir, `${rootId}.pb`);
  fs.writeFileSync(rootFile, '');
  fs.utimesSync(rootFile, baseMtimeSec, baseMtimeSec + 100);
  for (let i = 1; i <= 35; i++) {
    const subId = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
    subIds.push(subId);
    const f = path.join(scanConvDir, `${subId}.pb`);
    fs.writeFileSync(f, '');
    fs.utimesSync(f, baseMtimeSec, baseMtimeSec + 50 - i);
  }
  let ownershipRootFetched = false;
  const server = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      const id = info.json.conversationId;
      if (id === rootId) ownershipRootFetched = true;
      res.end(JSON.stringify({
        conversation: {
          id,
          metadata: id === rootId ? {} : { parentConversationId: rootId },
          annotations: { title: id === rootId ? 'Root Before Idle Hang' : `Sub ${id}` },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T01:00:00Z' },
        },
      }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({
        conversations: [{
          id: rootId,
          annotations: { title: 'Root Before Idle Hang' },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T01:00:00Z' },
        }],
      }));
      return;
    }
    if (info.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
      res.end(JSON.stringify({}));
      return;
    }
    res.end('{}');
  });

  const blockUntilAbort = sig => new Promise((_resolve, reject) => {
    if (sig?.aborted) {
      reject(sig.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => reject(new Error('waitForIdle was never aborted by softStopAt')), 30_000);
    timer.unref?.();
    sig?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(sig.reason ?? new Error('aborted'));
    }, { once: true });
  });

  // 2a. Worker loop blocks in waitForIdle after ownership probe finds rootId -> returns partial list near softStopAt!
  const workerState = createAntigravityListState();
  const workerStart = performance.now();
  const workerResult = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r2-7',
    limit: 20,
    timeoutMs: 350,
    env: { ANTIGRAVITY_APP_DATA_DIR: scanAppData },
    listState: workerState,
    concurrency: 1,
    waitForIdle: sig => {
      if (!ownershipRootFetched) return Promise.resolve();
      return blockUntilAbort(sig);
    },
  });
  const workerElapsed = performance.now() - workerStart;
  assert.ok(workerElapsed < 2_000, `worker waitForIdle must abort at softStopAt (took ${Math.round(workerElapsed)}ms)`);
  assert.deepEqual(workerResult.conversations.map(c => c.conversation_id), [rootId]);
  assert.ok(workerResult.warnings.includes(ANTIGRAVITY_PARTIAL_LIST_WARNING), `expected partial warning; got ${JSON.stringify(workerResult.warnings)}`);

  // 2b. Ownership probe blocks immediately in waitForIdle -> returns stale snapshot if fresh, or route_unverified if none!
  const staleState = createAntigravityListState();
  staleState.lastSnapshot = {
    conversations: [{ conversation_id: rootId, title: 'Cached Stale Root', status: 'idle', project_id: '', updated_at: '' }],
    capturedAt: performance.now(),
  };
  const ownerStaleStart = performance.now();
  const staleResult = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r2-7',
    limit: 20,
    timeoutMs: 300,
    env: { ANTIGRAVITY_APP_DATA_DIR: scanAppData },
    listState: staleState,
    waitForIdle: blockUntilAbort,
  });
  const ownerStaleElapsed = performance.now() - ownerStaleStart;
  assert.ok(ownerStaleElapsed < 2_000, `ownership waitForIdle must abort at softStopAt (took ${Math.round(ownerStaleElapsed)}ms)`);
  assert.deepEqual(staleResult.conversations.map(c => c.conversation_id), [rootId]);
  assert.ok(staleResult.warnings.includes(ANTIGRAVITY_STALE_LIST_WARNING));

  const emptyState = createAntigravityListState();
  const ownerEmptyStart = performance.now();
  await assert.rejects(
    listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok-r2-7',
      limit: 20,
      timeoutMs: 300,
      env: { ANTIGRAVITY_APP_DATA_DIR: scanAppData },
      listState: emptyState,
      waitForIdle: blockUntilAbort,
    }),
    err => err.reason === 'route_unverified',
  );
  const ownerEmptyElapsed = performance.now() - ownerEmptyStart;
  assert.ok(ownerEmptyElapsed < 2_000, `ownership waitForIdle without snapshot must fail promptly (took ${Math.round(ownerEmptyElapsed)}ms)`);

  // 3. R2-9: Non-integer float remainingMs(signal) is rounded to integer budget_ms so sanitizeEvent preserves it!
  const call1 = startCall({ deadlineMs: 4_321.75 });
  t.after(() => call1.dispose());
  await new Promise(resolve => setTimeout(resolve, 15));
  await runWithDiagContext({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'list_conversations',
    app: 'antigravity',
  }, () => listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r2-9',
    limit: 5,
    signal: call1.signal,
    env: {},
  }));

  const call2 = startCall({ deadlineMs: 5_432.65 });
  t.after(() => call2.dispose());
  await new Promise(resolve => setTimeout(resolve, 15));
  await runWithDiagContext({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'send',
    app: 'antigravity',
  }, () => sendAntigravityMessageDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r2-9',
    conversationId: rootId,
    text: 'hello float budget',
    signal: call2.signal,
  }));

  const diagEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 });
  const listRpcSpans = diagEvents.filter(ev => ev.op === 'list_conversations' && ev.phase === 'ls_rpc');
  const sendRpcSpans = diagEvents.filter(ev => ev.op === 'send' && ev.phase === 'ls_rpc');
  assert.ok(listRpcSpans.length >= 1, `expected list ls_rpc span; got ${JSON.stringify(diagEvents)}`);
  assert.ok(sendRpcSpans.length >= 1, `expected send ls_rpc span; got ${JSON.stringify(diagEvents)}`);
  for (const span of [...listRpcSpans, ...sendRpcSpans]) {
    assert.equal(Number.isSafeInteger(span.budget_ms) && span.budget_ms > 0, true, `budget_ms must survive sanitizeEvent as positive int: ${JSON.stringify(span)}`);
  }
});

test('Antigravity listing preserves sibling results when the direct surface times out', async t => {
  const { stateDir } = await nativeFixture(t);
  const csrfToken = 'test';
  let directClosed = false;
  const direct = await mockConnectServer(t, (_info, _req, res) => {
    res.on('close', () => { directClosed = true; });
  });
  let siblingWhilePending = false;
  const sibling = await mockConnectServer(t, (_info, _req, res) => {
    siblingWhilePending = !directClosed;
    res.end('{"conversations":[{"conversationId":"other"}]}');
  });
  const host = await startAntigravityHostServer({ stateDir, lsAddress: sibling.lsAddress, csrfToken, env: {} });
  t.after(() => host.close());
  const call = startCall({ deadlineMs: 3_000 });
  t.after(() => call.dispose());
  const env = { ANTIGRAVITY_LS_ADDRESS: direct.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken };
  const result = await listAntigravityConversations({ stateDir, env, signal: call.signal });
  assert.equal(siblingWhilePending, true);
  assert.deepEqual(result.conversations.map(row => row.conversation_id), ['other']);
  assert.ok(result.warnings.some(warning => /direct/i.test(warning)));
  const controller = new AbortController();
  const listing = listAntigravityConversations({ stateDir, env, signal: controller.signal });
  controller.abort();
  await assert.rejects(listing, { name: 'AbortError' });
});

test('Antigravity stale listings exclude confirmed archived, missing and child conversations', async t => {
  const { root } = await nativeFixture(t);
  const dir = path.join(root, 'conversations');
  fs.mkdirSync(dir);
  const [archived, missing, child, pending] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const ids = [archived, missing, child, pending];
  for (const id of ids) fs.writeFileSync(path.join(dir, id + '.db'), '');
  const { lsAddress } = await mockConnectServer(t, ({ json }, _req, res) => {
    const id = json.conversationId;
    if (id === missing) return res.writeHead(404).end('{"code":"not_found"}');
    res.end(JSON.stringify({ conversation: {
      id, ...(id === archived ? { archived: true } : id === child ? { parentConversationId: pending } : {}),
    } }));
  });
  const listState = createAntigravityListState();
  listState.preferDiskIndexUntil = performance.now() + 60_000;
  listState.boundConversationsDir = dir;
  listState.lastSnapshot = { conversations: ids.map(conversation_id => ({ conversation_id })), capturedAt: performance.now() };
  listState.timeoutBackoffCache.set(pending, {
    checkedAt: performance.now(), mtimeMs: fs.statSync(path.join(dir, pending + '.db')).mtimeMs,
  });
  const result = await listAntigravityConversationsDirect({
    env: { ANTIGRAVITY_APP_DATA_DIR: root }, lsAddress, csrfToken: 'test', listState,
  });
  assert.deepEqual(result.conversations.map(row => row.conversation_id), [pending]);
  assert.deepEqual(listState.snapshotIfFresh().map(row => row.conversation_id), [pending]);
  assert.deepEqual(result.warnings, [ANTIGRAVITY_STALE_LIST_WARNING]);
});

test('Antigravity disk listing preserves a complete snapshot when a scan is incomplete', async t => {
  const { root } = await nativeFixture(t);
  const dir = path.join(root, 'conversations');
  fs.mkdirSync(dir);
  const main = crypto.randomUUID();
  const mainDb = path.join(dir, main + '.db');
  fs.writeFileSync(mainDb, '');
  fs.utimesSync(mainDb, 100, 100);
  for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(dir, crypto.randomUUID() + '.db'), '');
  const stalled = crypto.randomUUID();
  const { lsAddress } = await mockConnectServer(t, ({ json }, _req, res) => {
    const id = json.conversationId;
    if (id === stalled) return;
    res.end(JSON.stringify({ conversation: { id, ...(id === main ? {} : { parentConversationId: main }) } }));
  });
  const listState = createAntigravityListState();
  listState.preferDiskIndexUntil = performance.now() + 60_000;
  const complete = { conversations: [{ conversation_id: main }], capturedAt: performance.now() };
  listState.lastSnapshot = complete;
  let metrics;
  const list = () => listAntigravityConversationsDirect({
    env: { ANTIGRAVITY_APP_DATA_DIR: root }, lsAddress, csrfToken: 'test', listState,
    onMetrics: value => { metrics = value; },
  });
  await t.test('probe cap', async () => {
    const result = await list();
    assert.equal(metrics.scanned, 250);
    assert.equal(metrics.partial, true);
    assert.ok(result.warnings.length > 0);
    assert.equal(listState.lastSnapshot, complete);
  });
  fs.writeFileSync(path.join(dir, stalled + '.db'), '');
  for (const phase of ['timeout', 'backoff']) {
    await t.test(phase, async () => {
      const result = await list();
      assert.deepEqual(result.conversations.map(row => row.conversation_id), [main]);
      assert.equal(metrics.partial, true);
      assert.deepEqual(result.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING]);
      assert.equal(listState.lastSnapshot, complete);
    });
  }
});

test('Antigravity Connect refuses generic health JSON as a target or a list response', async t => {
  const { lsAddress } = await mockConnectServer(t, (_info, _req, res) => res.end('{"status":"ok"}'));
  const options = { lsAddress, csrfToken: 'test' };
  const incompatible = error => error.reason === 'protocol_incompatible';
  await assert.rejects(getAntigravityConversationDirect({ ...options, conversationId: 'target' }), incompatible);
  await assert.rejects(probeAntigravityLsHealth(options), incompatible);
  await assert.rejects(listAntigravityConversationsDirect(options), incompatible);
});

test('Antigravity Connect filters mismatched roots and parent markers masked by empty aliases', async t => {
  const conversations = [
    { id: 'main', metadata: { rootConversationId: 'main', parentConversationId: '' } },
    { id: 'sub', metadata: { root_conversation_id: 'main' } },
    { id: 'mixed', metadata: { parentConversationId: '' }, parent_conversation_id: 'main' },
  ];
  const { lsAddress } = await mockConnectServer(t, ({ json }, _req, res) => {
    res.end(JSON.stringify(json.conversationId ? { conversation: conversations[1] } : { conversations }));
  });
  const options = { lsAddress, csrfToken: 'test' };
  const list = await listAntigravityConversationsDirect(options);
  assert.deepEqual(list.conversations.map(c => c.conversation_id), ['main']);
  const record = await getAntigravityConversationDirect({ ...options, conversationId: 'sub' });
  assert.equal(record.isSubagent, true);
});

test('Antigravity CLI ambiguous RPC codes override incidental diagnostics', async t => {
  const { lsAddress } = await mockUnimplementedSendServer(t);
  for (const [out, stderr] of [
    [{ code: 'deadline_exceeded' }, 'Warning: optional config file not found'],
    [{ error: { code: 'unavailable' } }, 'Usage: agy agentapi send-message'],
    [{}, 'rpc error: code = DeadlineExceeded desc = timeout\nUsage: agy'],
    [{}, '{"code":"deadline_exceeded"}\nUsage: agy'],
    [{ code: 'invalid_argument' }, '{"error":{"code":"unavailable"}}\nUsage: agy'],
    [{ response: { sendMessage: { recipientId: 'target' } } }, 'Usage: agy'],
    [{}, '{"response":{"sendMessage":{"recipientId":"target"}}}\nUsage: agy'],
  ]) {
    await assert.rejects(sendAntigravityMessageDirect({
      lsAddress, csrfToken: 'test', conversationId: 'target', text: 'once',
      binary: { command: 'fake-agy', prefixArgs: [] },
      execFileImpl(_cmd, _args, _options, callback) {
        queueMicrotask(() => callback(Object.assign(new Error('exit 1'), { code: 1 }), JSON.stringify(out), stderr));
        return { kill() {} };
      },
    }), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  }
});

test('Antigravity Connect never resends a written message on an unexpected 200 response', async t => {
  let response = {};
  const { lsAddress, requests } = await mockConnectServer(t, (_info, _req, res) => res.end(JSON.stringify(response)));
  let cliCalls = 0;
  const send = () => sendAntigravityMessageDirect({
    lsAddress, csrfToken: 'test', conversationId: 'target', text: 'once',
    binary: { command: 'fake-agy', prefixArgs: [] },
    execFileImpl(_cmd, _args, _options, callback) {
      cliCalls++;
      callback(null, '{"response":{"sendMessage":{"recipientId":"target"}}}');
    },
  });
  assert.equal((await send()).status, 'submitted');
  const invalid = [
    { conversations: [] }, { success: false }, { status: 'rejected' }, { conversation: { conversationId: 'other' } },
  ];
  for (response of invalid) {
    await assert.rejects(send(), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  }
  assert.equal(cliCalls, 0);
  assert.equal(requests.length, invalid.length + 1);
});

test('Antigravity Connect never echoes arbitrary short response codes in errors', async t => {
  const marker = 'private_detail';
  const { lsAddress } = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(400).end(JSON.stringify({ code: marker }));
  });
  await assert.rejects(sendAntigravityMessageDirect({
    lsAddress, csrfToken: 'test', conversationId: 'target', text: 'once',
  }), error => error.reason === 'request_rejected' && !error.message.includes(marker));
});

test('R3-3: foreign JSON HTTP servers on a reused port fail GetConversation and probeViaGetConversation with protocol_incompatible and clear snapshot', async t => {
  let status = 404;
  let body = {};
  const foreignServer = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });

  const makeDiskBoundState = () => {
    const state = createAntigravityListState();
    state.boundConversationsDir = '/fake/disk/dir';
    state.lastSnapshot = {
      conversations: [{ conversation_id: 'stale-root-r3-3', title: 'Stale', status: 'idle', project_id: '', updated_at: '' }],
      capturedAt: performance.now(),
    };
    return state;
  };

  // 1. Foreign HTTP 404 JSON without Connect code:"not_found" -> protocol_incompatible + clears snapshot.
  for (const foreign404 of [{}, { error: 'route not found' }, { message: 'Cannot POST /product.v1.ConversationService/GetConversation' }]) {
    status = 404;
    body = foreign404;
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: foreignServer.lsAddress, csrfToken: 'tok-r3-3', conversationId: 'conv-r3-3' }),
      err => err.reason === 'protocol_incompatible',
      `GetConversation must reject foreign 404 ${JSON.stringify(foreign404)} as protocol_incompatible`,
    );
    const state = makeDiskBoundState();
    await assert.rejects(
      probeAntigravityLsHealth({ lsAddress: foreignServer.lsAddress, csrfToken: 'tok-r3-3', listState: state }),
      err => err.reason === 'protocol_incompatible',
      `probeViaGetConversation must reject foreign 404 ${JSON.stringify(foreign404)} as protocol_incompatible`,
    );
    assert.equal(state.lastSnapshot, null, 'protocol_incompatible health probe must clear cached snapshot');
  }

  // 2. Foreign HTTP 200 JSON {} or {"hello":"world"} -> probeViaGetConversation rejects as protocol_incompatible + clears snapshot!
  for (const foreign200 of [{}, { hello: 'world' }, { ok: true }]) {
    status = 200;
    body = foreign200;
    const state = makeDiskBoundState();
    await assert.rejects(
      probeAntigravityLsHealth({ lsAddress: foreignServer.lsAddress, csrfToken: 'tok-r3-3', listState: state }),
      err => err.reason === 'protocol_incompatible',
      `probeViaGetConversation must reject foreign 200 ${JSON.stringify(foreign200)} as protocol_incompatible`,
    );
    assert.equal(state.lastSnapshot, null, 'foreign 200 JSON health probe must clear cached snapshot');
  }

  // 3. Genuine Connect HTTP 404 {"code":"not_found"} -> healthy probe, preserves snapshot, and GetConversation returns target_unavailable!
  status = 404;
  body = { code: 'not_found', message: 'conversation not found' };
  const healthyState = makeDiskBoundState();
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: foreignServer.lsAddress, csrfToken: 'tok-r3-3', listState: healthyState }),
    true,
  );
  assert.notEqual(healthyState.lastSnapshot, null, 'healthy Connect not_found probe must preserve cached snapshot');
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: foreignServer.lsAddress, csrfToken: 'tok-r3-3', conversationId: 'conv-r3-3' }),
    err => err.reason === 'target_unavailable' && err.rpcCode === 'not_found',
  );
});

test('R7-1: foreground listAntigravityConversationsDirect uses async disk discovery, yields to event loop, honors waitForIdle/signal, and avoids sync lstatSync', async t => {
  const fixture = await nativeFixture(t);
  const appData = path.join(fixture.root, 'r7-async-app');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const rootId = '11111111-1111-4111-8111-000000000001';
  const knownSubIds = [];
  const otherSubIds = [];
  const baseSec = Math.floor(Date.now() / 1000);
  const writeConv = (id, offsetSec) => {
    const file = path.join(convDir, `${id}.pb`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, baseSec, baseSec + offsetSec);
  };
  writeConv(rootId, 200);
  for (let i = 1; i <= 10; i++) {
    const id = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
    knownSubIds.push(id);
    writeConv(id, 100 + i);
  }
  for (let i = 1; i <= 25; i++) {
    const id = `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`;
    otherSubIds.push(id);
    writeConv(id, 50 + i);
  }

  let getRpcCount = 0;
  const server = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      getRpcCount++;
      const id = info.json.conversationId;
      res.end(JSON.stringify({
        conversation: {
          id,
          metadata: id === rootId ? {} : { parentConversationId: rootId },
          annotations: { title: id === rootId ? 'Async Root' : `Sub ${id}` },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T05:00:00Z' },
        },
      }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({
        conversations: [{
          id: rootId,
          annotations: { title: 'Async Root' },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T05:00:00Z' },
        }],
      }));
      return;
    }
    res.end('{}');
  });

  const syncCandidateLstats = [];
  const asyncCandidateLstats = [];
  const origLstatSync = fs.lstatSync;
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    if (String(p).startsWith(convDir)) syncCandidateLstats.push(String(p));
    return origLstatSync.call(fs, p, ...rest);
  });
  t.mock.method(fs.promises, 'lstat', (p, ...rest) => {
    if (String(p).startsWith(convDir) && String(p).endsWith('.pb')) asyncCandidateLstats.push(path.basename(String(p)));
    return origAsyncLstat.call(fs.promises, p, ...rest);
  });

  // 1. Rule A (explicitAppData): zero sync lstatSync, skips state.subagentIds before async lstat, yields to event loop, calls waitForIdle across chunks.
  const listState = createAntigravityListState();
  for (const id of knownSubIds) listState.subagentIds.add(id);
  let idleCallsDuringDiscovery = 0;
  let eventLoopTickFired = false;
  const listPromise = listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r7-1',
    limit: 20,
    env: { ANTIGRAVITY_APP_DATA_DIR: appData },
    listState,
    scanChunkSize: 8,
    waitForIdle: async () => {
      if (getRpcCount === 0) idleCallsDuringDiscovery++;
    },
  });
  setImmediate(() => { eventLoopTickFired = true; });
  const result = await listPromise;
  assert.equal(eventLoopTickFired, true, 'foreground disk discovery must yield to the event loop');
  assert.deepEqual(syncCandidateLstats, [], 'foreground listAntigravityConversationsDirect must never call fs.lstatSync on candidate files');
  assert.ok(idleCallsDuringDiscovery >= 3, `expected waitForIdle before and between scan chunks (saw ${idleCallsDuringDiscovery})`);
  for (const subId of knownSubIds) {
    assert.equal(asyncCandidateLstats.includes(`${subId}.pb`), false, `known subagent ${subId} must be skipped before fs.promises.lstat`);
  }
  assert.deepEqual(result.conversations.map(c => c.conversation_id), [rootId]);

  // 2. Rule B (home dir -> hasAnyDiskCandidateAsync): zero sync lstatSync!
  const fakeHome = path.join(fixture.root, 'r7-home-rule-b');
  const homeConvDir = path.join(fakeHome, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(homeConvDir, { recursive: true });
  fs.writeFileSync(path.join(homeConvDir, `${rootId}.pb`), '');
  syncCandidateLstats.length = 0;
  const ruleBHomeLstats = [];
  const ruleBOrigLstatSync = fs.lstatSync;
  t.mock.restoreAll();
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    if (String(p).startsWith(homeConvDir)) ruleBHomeLstats.push(String(p));
    return ruleBOrigLstatSync.call(fs, p, ...rest);
  });
  const ruleBRes = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r7-1',
    limit: 20,
    env: process.platform === 'win32' ? { USERPROFILE: fakeHome } : { HOME: fakeHome },
  });
  assert.deepEqual(ruleBHomeLstats, [], 'Rule B hasAnyDiskCandidateAsync must never call fs.lstatSync');
  assert.deepEqual(ruleBRes.conversations.map(c => c.conversation_id), [rootId]);

  // 3. Aborting signal during async discovery waitForIdle aborts promptly with 0 RPCs!
  getRpcCount = 0;
  const ac = new AbortController();
  let sawDiscoveryWait = 0;
  await assert.rejects(
    listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'tok-r7-1',
      limit: 20,
      env: { ANTIGRAVITY_APP_DATA_DIR: appData },
      signal: ac.signal,
      scanChunkSize: 8,
      waitForIdle: async sig => {
        sawDiscoveryWait++;
        if (sawDiscoveryWait === 2) {
          ac.abort(Object.assign(new Error('cancelled during discovery'), { name: 'AbortError', code: 'ABORT_ERR' }));
        }
        if (sig?.aborted) throw sig.reason;
      },
    }),
    err => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
  );
  assert.equal(getRpcCount, 0, 'aborted async discovery must issue 0 GetConversation RPCs');
});

test('R7-2: connectRpc maps non-JSON 502/503/504 and code:unavailable to route_unavailable, and HTTP 408 / code:deadline_exceeded to route_unverified', async t => {
  const fixture = await nativeFixture(t);
  let status = 503;
  let rawPayload = Buffer.from('<html>503 Service Unavailable</html>', 'utf8');
  let listMode = 'direct';
  const rootId = '44444444-4444-4444-8444-444444444444';

  const server = await mockConnectServer(t, (info, _req, res) => {
    if (listMode === 'fallback_408' && info.url === '/product.v1.ConversationService/GetConversation') {
      if (info.json?.conversationId === rootId) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: rootId,
            annotations: { title: 'Recovered After 408' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T06:00:00Z' },
          },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found' }));
      return;
    }
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(rawPayload);
  });

  // 1. Non-JSON (HTML/plain text) and invalid UTF-8 on 502/503/504 -> route_unavailable (NOT protocol_incompatible).
  for (const code of [502, 503, 504]) {
    for (const payload of [
      Buffer.from(`<html>${code} Bad Gateway</html>`, 'utf8'),
      Buffer.from([0xff, 0xfe, 0x80]), // invalid UTF-8
      Buffer.from('"not-an-object"', 'utf8'),
    ]) {
      status = code;
      rawPayload = payload;
      await assert.rejects(
        getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok-r7-2', conversationId: rootId }),
        err => err.reason === 'route_unavailable',
        `HTTP ${code} with non-JSON/invalid UTF-8 must throw route_unavailable`,
      );
    }
  }

  // 2. Connect code:"unavailable" on HTTP 503, 500, and 200 -> route_unavailable.
  for (const code of [503, 500, 200]) {
    status = code;
    rawPayload = Buffer.from(JSON.stringify({ code: 'unavailable', message: 'server overloaded' }), 'utf8');
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok-r7-2', conversationId: rootId }),
      err => err.reason === 'route_unavailable' && err.rpcCode === 'unavailable',
      `HTTP ${code} code:unavailable must map to route_unavailable`,
    );
  }

  // 3. HTTP 408 (JSON, empty, plain text) and Connect code:"deadline_exceeded" (HTTP 408, 504, 200) -> route_unverified.
  for (const [code, body] of [
    [408, JSON.stringify({ code: 'deadline_exceeded' })],
    [408, '{}'],
    [408, 'Request Timeout'],
    [504, JSON.stringify({ code: 'deadline_exceeded' })],
    [200, JSON.stringify({ code: 'deadline_exceeded' })],
  ]) {
    status = code;
    rawPayload = Buffer.from(body, 'utf8');
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok-r7-2', conversationId: rootId }),
      err => err.reason === 'route_unverified',
      `HTTP ${code} body=${body} must map to route_unverified`,
    );
  }

  // 4. Verify ListConversations HTTP 408 / deadline_exceeded triggers BOTH Rule B disk-scan fallback AND probeAntigravityLsHealth GetConversation fallback!
  const appData = path.join(fixture.root, 'r7-408-app');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, `${rootId}.pb`), '');
  listMode = 'fallback_408';
  status = 408;
  rawPayload = Buffer.from(JSON.stringify({ code: 'deadline_exceeded' }), 'utf8');

  const listState = createAntigravityListState();
  const listed = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok-r7-2',
    limit: 10,
    env: { ANTIGRAVITY_APP_DATA_DIR: appData },
    listState,
  });
  assert.deepEqual(listed.conversations.map(c => c.conversation_id), [rootId]);

  const healthState = createAntigravityListState();
  assert.equal(
    await probeAntigravityLsHealth({ lsAddress: server.lsAddress, csrfToken: 'tok-r7-2', listState: healthState }),
    true,
    'probeAntigravityLsHealth must fall back to GetConversation on HTTP 408 deadline_exceeded',
  );
});

test('R7-7 & R7-8: sendAntigravityMessageDirect checks custom env NODE_DEBUG, and localhost non-loopback DNS is rejected before sending CSRF', async t => {
  const receivedHeaders = [];
  const server = await mockConnectServer(t, (info, _req, res) => {
    receivedHeaders.push(info.headers);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      conversation: {
        id: 'conv-r7-loop',
        annotations: { title: 'Loopback OK' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    }));
  });
  const port = Number(server.lsAddress.split(':').at(-1));
  let cliSpawns = 0;
  const spyExecFile = () => { cliSpawns++; throw new Error('must not spawn CLI'); };

  // 1. R7-7: custom env with NODE_DEBUG or NODE_DEBUG_NATIVE is blocked even when process.env is clean.
  for (const badEnv of [{ NODE_DEBUG: 'http' }, { NODE_DEBUG_NATIVE: 'tls' }]) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'secret-csrf-r7',
        conversationId: 'conv-r7-loop',
        text: 'hello',
        env: badEnv,
        binary: { command: 'fake-agy', prefixArgs: [] },
        execFileImpl: spyExecFile,
      }),
      err => err.reason === 'access_denied' && err.deliveryUnknown === false,
      `custom env ${JSON.stringify(badEnv)} must reject with access_denied`,
    );
  }
  assert.equal(receivedHeaders.length, 0, 'blocked NODE_DEBUG send must issue 0 RPC requests');
  assert.equal(cliSpawns, 0, 'blocked NODE_DEBUG send must issue 0 CLI spawns');

  // 2. R7-8: Non-loopback localhost DNS (both { all: true } mixed array and single non-loopback IP) is rejected BEFORE sending CSRF headers!
  for (const mode of ['all_mixed', 'single_remote']) {
    const mockLookup = t.mock.method(dns, 'lookup', (_host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      const options = typeof opts === 'function' ? {} : (opts || {});
      if (options.all) {
        callback(null, mode === 'all_mixed'
          ? [{ address: '127.0.0.1', family: 4 }, { address: '93.184.216.34', family: 4 }]
          : [{ address: '192.0.2.1', family: 4 }]);
      } else {
        callback(null, '192.0.2.1', 4);
      }
    });
    try {
      await assert.rejects(
        getAntigravityConversationDirect({
          lsAddress: `localhost:${port}`,
          csrfToken: 'secret-csrf-r7',
          conversationId: 'conv-r7-loop',
        }),
        err => err.reason === 'route_unverified' && err.code === 'ANTIGRAVITY_NON_LOOPBACK' && err.deliveryUnknown === false,
        `connectRpc must reject non-loopback localhost (${mode})`,
      );
      await assert.rejects(
        sendAntigravityMessageDirect({
          lsAddress: `localhost:${port}`,
          csrfToken: 'secret-csrf-r7',
          conversationId: 'conv-r7-loop',
          text: 'do not leak',
          binary: { command: 'fake-agy', prefixArgs: [] },
          execFileImpl: spyExecFile,
        }),
        err => err.reason === 'route_unverified' && err.code === 'ANTIGRAVITY_NON_LOOPBACK' && err.deliveryUnknown === false,
        `sendViaConnectRpc must reject non-loopback localhost (${mode})`,
      );
    } finally {
      mockLookup.mock.restore();
    }
  }
  assert.equal(receivedHeaders.length, 0, 'non-loopback localhost resolution must never transmit CSRF headers');
  assert.equal(cliSpawns, 0, 'non-loopback localhost rejection must not fall back to CLI');

  // 3. Valid loopback localhost resolution (127.0.0.1) succeeds cleanly for both connectRpc and sendViaConnectRpc.
  const okLookup = t.mock.method(dns, 'lookup', (_host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'function' ? {} : (opts || {});
    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
  });
  try {
    const conv = await getAntigravityConversationDirect({
      lsAddress: `localhost:${port}`,
      csrfToken: 'secret-csrf-r7',
      conversationId: 'conv-r7-loop',
    });
    assert.equal(conv.conversation_id, 'conv-r7-loop');
  } finally {
    okLookup.mock.restore();
  }
});

test('R7-6: Windows .bat/.cmd shims allow metachar parent dirs, unquoted %~dp0, PATH .cmd/.bat, and MSIX App Execution Alias fallback', t => {
  const filesOnly = known => candidate => known.includes(candidate);

  // 1. Directory containing &, !, ^, ;, % works for %~dp0-relative shims (both quoted and unquoted)!
  const metaDir = 'C:\\Users\\R&D!^;100%\\.gemini\\antigravity\\bin';
  const shim = path.win32.join(metaDir, 'agentapi.bat');
  const exe = path.win32.join(metaDir, 'agy.exe');
  const relExe = path.win32.resolve(metaDir, '..\\native\\agentapi.exe');

  for (const [content, expected] of [
    ['@echo off\r\n"%~dp0\\agy.exe" agentapi %*\r\n', { command: exe, prefixArgs: ['agentapi'] }],
    ['@echo off\r\n%~dp0\\agy.exe agentapi %*\r\n', { command: exe, prefixArgs: ['agentapi'] }],
    ['@echo off\r\n%~dp0\\..\\native\\agentapi.exe %*\r\n', { command: relExe, prefixArgs: [] }],
    ['@echo off\r\n%dp0%\\agy.exe %*\r\n', { command: exe, prefixArgs: ['agentapi'] }],
  ]) {
    const resolved = resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, exe, relExe]),
      read: () => content,
    });
    assert.deepEqual(resolved, expected, `expected shim to resolve cleanly: ${JSON.stringify(content)}`);
  }

  // Metacharacters or % authored inside unquoted %~dp0 relative rest, unquoted targets, or forbidden chars in quoted targets remain rejected!
  for (const badContent of [
    '@echo off\r\n"%~dp0\\%EVIL%\\agy.exe" agentapi %*\r\n',
    '@echo off\r\n%~dp0\\sub&evil\\agy.exe agentapi %*\r\n',
    '@echo off\r\n"%~dp0\\sub|evil\\agy.exe" agentapi %*\r\n',
    '@echo off\r\nC:\\Users\\R&D\\agy.exe agentapi %*\r\n',
    '@echo off\r\n"C:\\%LOCALAPPDATA%\\agy.exe" agentapi %*\r\n',
  ]) {
    const resolved = resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: () => true,
      read: () => badContent,
    });
    assert.equal(resolved, null, `unsafe shim content must be rejected: ${JSON.stringify(badContent)}`);
  }

  // 2. Windows PATH loop discovers agentapi.cmd, agy.cmd, and agy.bat!
  const pathDir = 'C:\\tools\\ag';
  const targetAgy = 'C:\\opt\\Antigravity\\agy.exe';
  const targetApi = 'C:\\opt\\Antigravity\\agentapi.exe';
  for (const [shimName, targetExe, content, expectedPrefix] of [
    ['agentapi.cmd', targetApi, `@echo off\r\n"${targetApi}" %*\r\n`, []],
    ['agy.cmd', targetAgy, `@echo off\r\n"${targetAgy}" %*\r\n`, ['agentapi']],
    ['agy.bat', targetAgy, `@echo off\r\n"${targetAgy}" agentapi %*\r\n`, ['agentapi']],
  ]) {
    const shimPath = path.win32.join(pathDir, shimName);
    const resolved = resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: '',
      env: { PATH: pathDir, LOCALAPPDATA: '' },
      exists: filesOnly([shimPath, targetExe]),
      read: file => {
        assert.equal(file, shimPath);
        return content;
      },
    });
    assert.deepEqual(resolved, { command: targetExe, prefixArgs: expectedPrefix }, `PATH must resolve ${shimName}`);
  }

  // 3. Windows defaultFileProbe MSIX App Execution Alias fallback (EACCES from statSync on .exe -> lstatSync symlink non-dir + accessSync F_OK).
  const msixExe = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\agy.exe';
  const regularDeniedExe = 'C:\\Users\\Alice\\Denied\\agy.exe';
  const dirLinkExe = 'C:\\Users\\Alice\\DirLink\\agy.exe';
  const eacces = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  let accessShouldFail = false;
  t.mock.method(fs, 'statSync', candidate => {
    if (candidate === msixExe || candidate === regularDeniedExe || candidate === dirLinkExe) throw eacces();
    throw enoent();
  });
  t.mock.method(fs, 'lstatSync', candidate => {
    if (candidate === msixExe) return { isSymbolicLink: () => true, isDirectory: () => false };
    if (candidate === regularDeniedExe) return { isSymbolicLink: () => false, isDirectory: () => false };
    if (candidate === dirLinkExe) return { isSymbolicLink: () => true, isDirectory: () => true };
    throw enoent();
  });
  t.mock.method(fs, 'accessSync', (candidate, mode) => {
    if (candidate === msixExe && mode === fs.constants.F_OK && !accessShouldFail) return undefined;
    throw eacces();
  });

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: '',
      env: { PATH: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps', LOCALAPPDATA: '' },
    }),
    { command: msixExe, prefixArgs: ['agentapi'] },
    'MSIX App Execution Alias .exe must resolve via lstatSync symlink + accessSync F_OK fallback',
  );
  accessShouldFail = true;
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: '',
      env: { PATH: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps', LOCALAPPDATA: '' },
    }),
    null,
    'MSIX alias must fail closed if accessSync(F_OK) fails',
  );
  accessShouldFail = false;
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: '',
      env: { PATH: 'C:\\Users\\Alice\\Denied', LOCALAPPDATA: '' },
    }),
    null,
    'non-symlink EACCES .exe must not be accepted',
  );
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: '',
      env: { PATH: 'C:\\Users\\Alice\\DirLink', LOCALAPPDATA: '' },
    }),
    null,
    'directory-symlink EACCES .exe must not be accepted',
  );
});

test('R8-4/5/6/8/9: sync socket guard & strict loopback check, unquoted %~dp0<exe> & quoted abs metachars, Rule B remaining budget, fatal ANTIGRAVITY_NON_LOOPBACK, and BRIDGE_DEADLINE catch precedence', async t => {
  // 1. R8-4a (C2 P1-1): Synchronous DNS/TCP connect failure during sendViaConnectRpc never marks wrote=true / deliveryUnknown=true!
  {
    const syncErrLookup = t.mock.method(dns, 'lookup', (_host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      callback(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:45555'), { code: 'ECONNREFUSED' }));
    });
    try {
      await assert.rejects(
        sendAntigravityMessageDirect({
          lsAddress: 'localhost:45555',
          csrfToken: 'csrf-r8-4',
          conversationId: 'conv-r8-4',
          text: 'sync failure test',
        }),
        err => err?.reason === 'route_unavailable' && err?.deliveryUnknown === false,
        'synchronous connect failure must stay pre-write (route_unavailable, deliveryUnknown:false)',
      );
    } finally {
      syncErrLookup.mock.restore();
    }
  }

  // 2. R8-4b (C2 P1-1): Already-connected socket lacking a verified loopback remoteAddress is rejected BEFORE req.end(body) / wrote=true!
  {
    let endCalls = 0;
    const mockReq = t.mock.method(http, 'request', () => {
      const req = new EventEmitter();
      req.end = () => { endCalls++; };
      req.destroy = () => {};
      const fakeSocket = new EventEmitter();
      fakeSocket.connecting = false;
      fakeSocket.destroyed = false;
      fakeSocket.errored = null;
      fakeSocket.remoteAddress = undefined;
      req.socket = fakeSocket;
      return req;
    });
    try {
      await assert.rejects(
        getAntigravityConversationDirect({
          lsAddress: '127.0.0.1:45556',
          csrfToken: 'csrf-r8-4',
          conversationId: 'conv-r8-4',
        }),
        err => err?.reason === 'route_unverified' && err?.code === 'ANTIGRAVITY_NON_LOOPBACK' && err?.deliveryUnknown === false,
        'connectRpc must require strict loopback socket.remoteAddress before req.end',
      );
      await assert.rejects(
        sendAntigravityMessageDirect({
          lsAddress: '127.0.0.1:45556',
          csrfToken: 'csrf-r8-4',
          conversationId: 'conv-r8-4',
          text: 'must not write without loopback remoteAddress',
        }),
        err => err?.reason === 'route_unverified' && err?.code === 'ANTIGRAVITY_NON_LOOPBACK' && err?.deliveryUnknown === false,
        'sendViaConnectRpc must require strict loopback socket.remoteAddress before setting wrote=true',
      );
      assert.equal(endCalls, 0, 'req.end must never be called when socket.remoteAddress is missing/non-loopback');
    } finally {
      mockReq.mock.restore();
    }
  }

  // 3. R8-5 & R8-6 (C2 P2-2 & C2 P2-3): Unquoted %~dp0<exe> without extra slash & quoted absolute targets with &!^;
  {
    const filesOnly = known => candidate => known.includes(candidate);
    const shimDir = 'C:\\Users\\Alice\\.gemini\\antigravity\\bin';
    const shim = path.win32.join(shimDir, 'agentapi.bat');
    const agyExe = path.win32.join(shimDir, 'agy.exe');
    const apiExe = path.win32.join(shimDir, 'agentapi.exe');
    const relExe = path.win32.resolve(shimDir, '..\\native\\agentapi.exe');
    const metaAbsExe = 'C:\\Users\\R&D!^;Team\\AppData\\Local\\Programs\\Antigravity\\agy.exe';

    for (const [content, expected] of [
      ['@echo off\r\n%~dp0agy.exe %*\r\n', { command: agyExe, prefixArgs: ['agentapi'] }],
      ['@%~dp0agy.exe agentapi %*\r\n', { command: agyExe, prefixArgs: ['agentapi'] }],
      ['@echo off\r\n%~dp0agentapi.exe %*\r\n', { command: apiExe, prefixArgs: [] }],
      ['@echo off\r\n%~dp0..\\native\\agentapi.exe %*\r\n', { command: relExe, prefixArgs: [] }],
      [`@echo off\r\n"${metaAbsExe}" agentapi %*\r\n`, { command: metaAbsExe, prefixArgs: ['agentapi'] }],
      [`@"${metaAbsExe}" %*\r\n`, { command: metaAbsExe, prefixArgs: ['agentapi'] }],
    ]) {
      const resolved = resolveAntigravityExecutable({
        platform: 'win32',
        env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
        exists: filesOnly([shim, agyExe, apiExe, relExe, metaAbsExe]),
        read: () => content,
      });
      assert.deepEqual(resolved, expected, `expected shim to resolve cleanly: ${JSON.stringify(content)}`);
    }

    for (const badContent of [
      '@echo off\r\nC:agy.exe %*\r\n',
      '@echo off\r\n%~dp0 %*\r\n',
      '@echo off\r\nC:\\Users\\R&D\\agy.exe agentapi %*\r\n',
      '@echo off\r\nC:\\Users\\A!B\\agy.exe %*\r\n',
      '@echo off\r\nC:\\Users\\A^B\\agy.exe %*\r\n',
      '@echo off\r\nC:\\Users\\A;B\\agy.exe %*\r\n',
      '@echo off\r\n"C:\\Users\\R&D\\agy.exe" agentapi %* & calc.exe\r\n',
      '@echo off\r\n"C:\\Users\\bad|dir\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\bad<dir\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\bad>dir\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\100%\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\bad`dir\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\bad*dir\\agy.exe" agentapi %*\r\n',
      '@echo off\r\n"C:\\Users\\bad?dir\\agy.exe" agentapi %*\r\n',
    ]) {
      const resolved = resolveAntigravityExecutable({
        platform: 'win32',
        env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
        exists: () => true,
        read: () => badContent,
      });
      assert.equal(resolved, null, `expected rejected shim content: ${JSON.stringify(badContent)}`);
    }
  }

  // 4. R8-8 (C2 P2-5): Rule B probeTimeoutMs uses remaining budget; when <= 50ms remain, returns stale snapshot or route_unverified with 0 RPC calls.
  {
    const fixture = await nativeFixture(t);
    const appData = path.join(fixture.root, 'ag-r8-8');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(convDir, `10000000-0000-4000-8000-00000000000${i}.pb`), 'x');
    }
    let rpcCalls = 0;
    const server = await mockConnectServer(t, async (_info, _req, res) => {
      rpcCalls++;
      await new Promise(resolve => setTimeout(resolve, 600));
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [] }));
      }
    });
    const env = {
      ANTIGRAVITY_LS_ADDRESS: server.lsAddress,
      ANTIGRAVITY_APP_DATA_DIR: appData,
    };

    // 4a. When <= 50ms remain upon entering Rule B (e.g. 45ms budget after fast discovery), skip ListConversations RPC completely.
    const emptyState = createAntigravityListState();
    await assert.rejects(
      listAntigravityConversationsDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r8-8',
        limit: 10,
        timeoutMs: 45,
        env,
        listState: emptyState,
      }),
      err => err?.reason === 'route_unverified',
      'Rule B with <=50ms remaining and no snapshot must throw route_unverified without launching RPC',
    );
    assert.equal(rpcCalls, 0, 'Rule B with <=50ms remaining must not launch a ListConversations RPC');

    // 4b. With a fresh snapshot and <= 50ms remaining upon entering Rule B, return stale snapshot with 0 RPC calls.
    const cachedState = createAntigravityListState();
    cachedState.lastSnapshot = {
      conversations: [{ conversation_id: 'conv-cached-r8-8', title: 'Cached', status: 'idle' }],
      capturedAt: performance.now(),
    };
    const staleResult = await listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r8-8',
      limit: 10,
      timeoutMs: 45,
      env,
      listState: cachedState,
    });
    assert.equal(rpcCalls, 0, 'Rule B stale return with <=50ms remaining must launch 0 RPC calls');
    assert.deepEqual(staleResult.conversations.map(c => c.conversation_id), ['conv-cached-r8-8']);
    assert.ok(staleResult.warnings.includes(ANTIGRAVITY_STALE_LIST_WARNING));

    // 4c. When discovery consumes part of a 1_500ms budget (e.g. 650ms via waitForIdle), Rule B computes probeTimeoutMs
    //     from the REMAINING budget (~850ms * 0.4 <= 450ms), NOT the initial effectiveBudgetMs (1500 * 0.4 = 600ms)!
    const diagDir = path.join(fixture.root, 'diag-r8-8');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    let waitedOnce = false;
    await assert.rejects(
      runWithDiagContext({
        stateDir: diagDir,
        env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
        comp: 'antigravity',
        op: 'r8_rule_b_budget',
        app: 'antigravity',
      }, () => listAntigravityConversationsDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r8-8',
        limit: 10,
        timeoutMs: 1_500,
        env,
        listState: createAntigravityListState(),
        scanChunkSize: 2,
        waitForIdle: () => {
          if (waitedOnce) return Promise.resolve();
          waitedOnce = true;
          return new Promise(resolve => setTimeout(resolve, 650));
        },
      })),
      err => err?.reason === 'route_unverified',
    );
    const rpcEvents = readDiagnosticEvents({ stateDir: diagDir, limit: 50 }).filter(ev => ev.phase === 'ls_rpc');
    assert.ok(rpcEvents.length >= 1, 'expected at least one ls_rpc diagnostic span');
    assert.ok(
      rpcEvents[0].budget_ms <= 450,
      `Rule B probeTimeoutMs must derive from remaining budget (~340ms), not initial effectiveBudgetMs (600ms); saw ${rpcEvents[0].budget_ms}`,
    );
  }

  // 5. R8-9a (C2 P2-6): ANTIGRAVITY_NON_LOOPBACK is fatal in isFatalLsError (no 250-ID loop, no stale snapshot masking, clears snapshot & skips GetConversation probe fallback).
  {
    const fixture = await nativeFixture(t);
    const appData = path.join(fixture.root, 'ag-r8-9a');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(convDir, `20000000-0000-4000-8000-${String(i).padStart(12, '0')}.pb`), 'x');
    }
    let lookupCalls = 0;
    const poisonLookup = t.mock.method(dns, 'lookup', (_host, opts, cb) => {
      lookupCalls++;
      const callback = typeof opts === 'function' ? opts : cb;
      const options = typeof opts === 'function' ? {} : (opts || {});
      if (options.all) callback(null, [{ address: '192.0.2.99', family: 4 }]);
      else callback(null, '192.0.2.99', 4);
    });
    try {
      const state = createAntigravityListState();
      state.boundConversationsDir = convDir;
      state.lastSnapshot = {
        conversations: [{ conversation_id: 'stale-should-clear', title: 'Stale', status: 'idle' }],
        capturedAt: performance.now(),
      };
      await assert.rejects(
        listAntigravityConversationsDirect({
          lsAddress: 'localhost:45557',
          csrfToken: 'csrf-r8-9a',
          limit: 10,
          timeoutMs: 3_000,
          env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:45557', ANTIGRAVITY_APP_DATA_DIR: appData },
          listState: state,
          concurrency: 2,
        }),
        err => err?.code === 'ANTIGRAVITY_NON_LOOPBACK' && err?.reason === 'route_unverified',
        'disk-backed scan must abort fatally on ANTIGRAVITY_NON_LOOPBACK without stale cache masking',
      );
      assert.equal(state.lastSnapshot, null, 'fatal ANTIGRAVITY_NON_LOOPBACK must clear stale snapshot');
      assert.ok(lookupCalls <= 4, `ANTIGRAVITY_NON_LOOPBACK must abort immediately without 250-ID loop (saw ${lookupCalls} lookups)`);

      // probeAntigravityLsHealth must NOT set preferDiskIndexUntil or fall back to GetConversation on ANTIGRAVITY_NON_LOOPBACK!
      lookupCalls = 0;
      const probeState = createAntigravityListState();
      probeState.lastSnapshot = {
        conversations: [{ conversation_id: 'probe-stale', title: 'Stale', status: 'idle' }],
        capturedAt: performance.now(),
      };
      await assert.rejects(
        probeAntigravityLsHealth({
          lsAddress: 'localhost:45557',
          csrfToken: 'csrf-r8-9a',
          timeoutMs: 2_000,
          listState: probeState,
        }),
        err => err?.code === 'ANTIGRAVITY_NON_LOOPBACK',
      );
      assert.equal(lookupCalls, 1, 'probeAntigravityLsHealth must not fall back to GetConversation on ANTIGRAVITY_NON_LOOPBACK');
      assert.equal(probeState.preferDiskIndexUntil, 0, 'probeAntigravityLsHealth must not flip preferDiskIndexUntil on ANTIGRAVITY_NON_LOOPBACK');
      assert.equal(probeState.lastSnapshot, null, 'probeAntigravityLsHealth must clear snapshot on ANTIGRAVITY_NON_LOOPBACK');
    } finally {
      poisonLookup.mock.restore();
    }
  }

  // 6. R8-9b (C2 P2-7): awaitIdleUntilSoftStop & runDiscoveryWithDeadline throw BRIDGE_DEADLINE (never ABORT_ERR) when signal aborts with BRIDGE_DEADLINE.
  {
    const fixture = await nativeFixture(t);
    const appData = path.join(fixture.root, 'ag-r8-9b');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(convDir, `30000000-0000-4000-8000-${String(i).padStart(12, '0')}.pb`), 'x');
    }
    const server = await mockConnectServer(t, (_info, _req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
    const env = { ANTIGRAVITY_LS_ADDRESS: server.lsAddress, ANTIGRAVITY_APP_DATA_DIR: appData };

    // 6a. runDiscoveryWithDeadline: softStop aborts discSignal -> waitForIdle throws ABORT_ERR right as parent call hits BRIDGE_DEADLINE!
    {
      const call = startCall({ deadlineMs: 120 });
      t.after(() => call.dispose());
      await assert.rejects(
        listAntigravityConversationsDirect({
          lsAddress: server.lsAddress,
          csrfToken: 'csrf-r8-9b',
          limit: 10,
          timeoutMs: 120,
          signal: call.signal,
          env,
          scanChunkSize: 1,
          waitForIdle: idleSignal => new Promise((_resolve, reject) => {
            idleSignal.addEventListener('abort', () => {
              // Wait until parent deadline signal has also aborted, then reject with raw ABORT_ERR.
              setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), 60);
            }, { once: true });
          }),
        }),
        err => err?.code === 'BRIDGE_DEADLINE',
        'runDiscoveryWithDeadline must propagate BRIDGE_DEADLINE (never ABORT_ERR) when signal aborts with BRIDGE_DEADLINE',
      );
    }

    // 6b. awaitIdleUntilSoftStop (inside ownership probe of scanDiskBackedConversations):
    //     waitForIdle rejects with raw ABORT_ERR after parent deadline fires -> must throw BRIDGE_DEADLINE!
    {
      const call = startCall({ deadlineMs: 140 });
      t.after(() => call.dispose());
      let idleCalls = 0;
      await assert.rejects(
        listAntigravityConversationsDirect({
          lsAddress: server.lsAddress,
          csrfToken: 'csrf-r8-9b',
          limit: 10,
          timeoutMs: 140,
          signal: call.signal,
          env,
          scanChunkSize: 100,
          waitForIdle: idleSignal => {
            idleCalls++;
            // Let discovery finish immediately (1st waitForIdle not triggered when chunkSize=100),
            // then stall inside scanDiskBackedConversations's awaitIdleUntilSoftStop!
            return new Promise((_resolve, reject) => {
              idleSignal.addEventListener('abort', () => {
                setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), 70);
              }, { once: true });
            });
          },
        }),
        err => err?.code === 'BRIDGE_DEADLINE',
        'awaitIdleUntilSoftStop must propagate BRIDGE_DEADLINE (never ABORT_ERR) when signal aborts with BRIDGE_DEADLINE',
      );
      assert.ok(idleCalls >= 1, 'expected awaitIdleUntilSoftStop waitForIdle to be invoked');
    }
  }
});

test('R9 C2 P1-1 & P1-2: executeCli treats MAXBUFFER as delivery_unconfirmed, closes stdin, enforces wall-clock timer, and terminates process tree / escalates SIGKILL', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  // Mock LS that always falls back from Connect SendAgentMessage to CLI via HTTP 404.
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const fakeBinary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // 1. C2 P1-1: ERR_CHILD_PROCESS_STDIO_MAXBUFFER is ALWAYS delivery_unconfirmed (deliveryUnknown: true)
  //    even when stdout/stderr contain pre-delivery regex traps (usage:, permission_denied, ECONNREFUSED, not_found)!
  {
    const diagDir = path.join(fixture.root, 'diag-r9-maxbuf');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    await assert.rejects(
      runWithDiagContext({
        stateDir: diagDir,
        env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
        comp: 'antigravity',
        op: 'r9_maxbuf',
        app: 'antigravity',
      }, () => sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-cli',
        conversationId: 'conv-r9-maxbuf',
        text: 'hello maxbuffer',
        binary: fakeBinary,
        execFileImpl: (_cmd, _args, _opts, cb) => {
          const err = Object.assign(new RangeError('stdout maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          });
          queueMicrotask(() => cb(
            err,
            'usage: agentapi send-message\n{"code":"not_found"}',
            'permission_denied connectex: connection refused ECONNREFUSED',
          ));
          return { kill() {}, stdin: Object.assign(new EventEmitter(), { end() {} }) };
        },
      })),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
      'ERR_CHILD_PROCESS_STDIO_MAXBUFFER must never fall through to pre-delivery regex classifiers',
    );
    const cliSpan = readDiagnosticEvents({ stateDir: diagDir, limit: 20 }).find(ev => ev.phase === 'cli_exec');
    assert.ok(cliSpan, 'expected cli_exec diagnostic span');
    assert.equal(cliSpan.wrote, true);
    assert.equal(cliSpan.killed, true);
    assert.equal(cliSpan.detail, 'cli_killed');
    assert.equal(cliSpan.err_code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  }

  // 2. C2 P1-2a: Immediately attaches stdin error handler and calls stdin.end() on spawn; clears timer on success.
  {
    let stdinEnded = false;
    let stdinErrorListenerCount = 0;
    const receipt = await sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-cli',
      conversationId: 'conv-r9-stdin',
      text: 'hello stdin close',
      binary: fakeBinary,
      cliTimeoutMs: 5_000,
      execFileImpl: (_cmd, _args, _opts, cb) => {
        const fakeStdin = Object.assign(new EventEmitter(), {
          end() {
            stdinEnded = true;
            stdinErrorListenerCount = this.listenerCount('error');
            this.emit('error', Object.assign(new Error('EPIPE on stdin'), { code: 'EPIPE' }));
          },
        });
        setTimeout(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-r9-stdin' } } }), ''), 15);
        return { pid: 54321, kill() {}, stdin: fakeStdin };
      },
    });
    assert.equal(receipt.status, 'submitted');
    assert.equal(stdinEnded, true, 'executeCli must immediately call child.stdin.end() after spawn');
    assert.ok(stdinErrorListenerCount >= 1, 'executeCli must attach error listener on child.stdin before end()');
  }

  // 3. C2 P1-2b & R10 C2 P1-1: Wall-clock timer fires even WITHOUT a caller signal, spawns Windows
  //    taskkill.exe /T /F /PID FIRST (without calling child.kill() upfront!), omits signal from execFileImpl,
  //    terminates on MAXBUFFER, skips already-exited children, and triggers child.kill() fallback ONLY on
  //    taskkill nonzero exit / error / throw / falsy / 1.5s fallback timer!
  {
    // 3a. Happy win32 taskkill exit 0: taskkill /T /F runs BEFORE any child.kill(); child exits -> child.kill() never called!
    let killed = 0;
    let capturedOpts = null;
    const taskkillCalls = [];
    const childWinOk = Object.assign(new EventEmitter(), {
      pid: 42424,
      exitCode: null,
      signalCode: null,
      kill() { killed++; },
      stdin: Object.assign(new EventEmitter(), { end() {} }),
    });
    let killerWinOk = null;
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-cli',
        conversationId: 'conv-r9-timeout-win',
        text: 'hello cli timeout',
        binary: fakeBinary,
        cliTimeoutMs: 80,
        platform: 'win32',
        execFileImpl: (_cmd, _args, opts) => {
          capturedOpts = opts;
          return childWinOk;
        },
        spawnImpl: (cmd, args, opts) => {
          let unrefd = false;
          assert.equal(killed, 0, 'win32 taskkill must run BEFORE any child.kill() call');
          taskkillCalls.push({ cmd, args, opts, wasUnrefd: () => unrefd });
          killerWinOk = Object.assign(new EventEmitter(), { unref() { unrefd = true; } });
          return killerWinOk;
        },
      }),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
      'hung CLI without caller signal must time out via executeCli timer as delivery_unconfirmed',
    );
    assert.equal('signal' in (capturedOpts ?? {}), false, 'executeCli must omit signal from execFileImpl options');
    assert.equal(killed, 0, 'win32 terminateChild must NOT call child.kill() upfront before taskkill completes');
    assert.equal(taskkillCalls.length, 1, 'win32 terminateChild must spawn taskkill.exe for positive integer pid');
    assert.match(taskkillCalls[0].cmd, /\\System32\\taskkill\.exe$/i);
    assert.deepEqual(taskkillCalls[0].args, ['/T', '/F', '/PID', '42424']);
    assert.equal(taskkillCalls[0].opts.detached, true);
    assert.equal(taskkillCalls[0].opts.stdio, 'ignore');
    assert.equal(taskkillCalls[0].opts.windowsHide, true);
    assert.equal(taskkillCalls[0].wasUnrefd(), true);
    killerWinOk.emit('exit', 0, null);
    childWinOk.exitCode = 1;
    childWinOk.emit('exit', 1, null);
    assert.equal(killed, 0, 'taskkill exit 0 + child exit must never trigger child.kill() fallback');

    // 3b. taskkill nonzero exit (e.g. 128) triggers child.kill() fallback once.
    let killedNonZero = 0;
    let killerNonZero = null;
    const childNonZero = Object.assign(new EventEmitter(), {
      pid: 42425,
      exitCode: null,
      signalCode: null,
      kill() { killedNonZero++; },
      stdin: Object.assign(new EventEmitter(), { end() {} }),
    });
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-cli',
        conversationId: 'conv-r10-tk-nonzero',
        text: 'nonzero taskkill',
        binary: fakeBinary,
        cliTimeoutMs: 40,
        platform: 'win32',
        execFileImpl: () => childNonZero,
        spawnImpl: () => {
          assert.equal(killedNonZero, 0);
          killerNonZero = Object.assign(new EventEmitter(), { unref() {} });
          return killerNonZero;
        },
      }),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
    );
    assert.equal(killedNonZero, 0);
    killerNonZero.emit('exit', 128, null);
    assert.equal(killedNonZero, 1, 'nonzero taskkill exit must trigger child.kill() fallback');

    // 3c. taskkill 'error' event triggers child.kill() fallback once.
    let killedErr = 0;
    let killerErr = null;
    const childErr = Object.assign(new EventEmitter(), {
      pid: 42426,
      exitCode: null,
      signalCode: null,
      kill() { killedErr++; },
      stdin: Object.assign(new EventEmitter(), { end() {} }),
    });
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-cli',
        conversationId: 'conv-r10-tk-err',
        text: 'error taskkill',
        binary: fakeBinary,
        cliTimeoutMs: 40,
        platform: 'win32',
        execFileImpl: () => childErr,
        spawnImpl: () => {
          killerErr = Object.assign(new EventEmitter(), { unref() {} });
          return killerErr;
        },
      }),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
    );
    killerErr.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    killerErr.emit('exit', 1, null);
    assert.equal(killedErr, 1, 'taskkill error must trigger child.kill() fallback once');

    // 3d. spawnImpl throwing or returning null triggers child.kill() fallback immediately.
    for (const badSpawn of [() => { throw new Error('spawn failed'); }, () => null]) {
      let killedBad = 0;
      const childBad = Object.assign(new EventEmitter(), {
        pid: 42427,
        exitCode: null,
        signalCode: null,
        kill() { killedBad++; },
        stdin: Object.assign(new EventEmitter(), { end() {} }),
      });
      await assert.rejects(
        sendAntigravityMessageDirect({
          lsAddress: server.lsAddress,
          csrfToken: 'csrf-r9-cli',
          conversationId: 'conv-r10-tk-bad',
          text: 'bad spawn',
          binary: fakeBinary,
          cliTimeoutMs: 40,
          platform: 'win32',
          execFileImpl: () => childBad,
          spawnImpl: badSpawn,
        }),
        err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
      );
      assert.equal(killedBad, 1, 'failed/falsy taskkill spawn must fall back to child.kill()');
    }

    // 3e. Already-exited child calls NEITHER child.kill() NOR taskkill.exe.
    let killedExited = 0;
    let spawnedExited = 0;
    const acExited = new AbortController();
    const pExited = sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-cli',
      conversationId: 'conv-r10-already-exited',
      text: 'already exited',
      binary: fakeBinary,
      signal: acExited.signal,
      platform: 'win32',
      execFileImpl: () => Object.assign(new EventEmitter(), {
        pid: 42428,
        exitCode: 0,
        signalCode: null,
        kill() { killedExited++; },
        stdin: Object.assign(new EventEmitter(), { end() {} }),
      }),
      spawnImpl: () => { spawnedExited++; return Object.assign(new EventEmitter(), { unref() {} }); },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    acExited.abort(new DOMException('cancelled', 'AbortError'));
    await assert.rejects(pExited, err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true);
    assert.equal(killedExited, 0, 'already-exited child must not call child.kill()');
    assert.equal(spawnedExited, 0, 'already-exited child must not spawn taskkill');

    // 3f. ERR_CHILD_PROCESS_STDIO_MAXBUFFER calls terminateChild (spawning taskkill on win32)!
    let maxBufTaskkill = 0;
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-cli',
        conversationId: 'conv-r10-maxbuf-kill',
        text: 'maxbuffer kill',
        binary: fakeBinary,
        platform: 'win32',
        execFileImpl: (_cmd, _args, _opts, cb) => {
          const childMax = Object.assign(new EventEmitter(), {
            pid: 42429,
            exitCode: null,
            signalCode: null,
            kill() {},
            stdin: Object.assign(new EventEmitter(), { end() {} }),
          });
          queueMicrotask(() => cb(Object.assign(new Error('stdout maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          }), 'partial', ''));
          return childMax;
        },
        spawnImpl: (_cmd, args) => {
          maxBufTaskkill++;
          assert.deepEqual(args, ['/T', '/F', '/PID', '42429']);
          const k = Object.assign(new EventEmitter(), { unref() {} });
          queueMicrotask(() => k.emit('exit', 0, null));
          return k;
        },
      }),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
    );
    assert.equal(maxBufTaskkill, 1, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER must invoke terminateChild');
  }

  // 4. C2 P1-2c: POSIX terminateChild on abort escalates to SIGKILL after 1.5s unless child emits 'exit' first.
  {
    // 4a. Child ignores SIGTERM -> receives SIGKILL after 1.5s!
    const ac1 = new AbortController();
    const signals1 = [];
    const child1 = Object.assign(new EventEmitter(), {
      pid: 77701,
      exitCode: null,
      signalCode: null,
      kill(sig) { signals1.push(sig ?? 'SIGTERM'); },
      stdin: Object.assign(new EventEmitter(), { end() {} }),
    });
    const p1 = sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-cli',
      conversationId: 'conv-r9-posix-1',
      text: 'posix sigkill',
      binary: fakeBinary,
      signal: ac1.signal,
      platform: 'linux',
      execFileImpl: () => child1,
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    ac1.abort(new DOMException('cancelled', 'AbortError'));
    await assert.rejects(p1, err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true);
    assert.deepEqual(signals1, ['SIGTERM']);
    await new Promise(resolve => setTimeout(resolve, 1_650));
    assert.deepEqual(signals1, ['SIGTERM', 'SIGKILL'], 'POSIX terminateChild must escalate to SIGKILL after 1.5s');

    // 4b. Child exits cleanly on SIGTERM -> 'exit' cancels SIGKILL timer!
    const ac2 = new AbortController();
    const signals2 = [];
    const child2 = Object.assign(new EventEmitter(), {
      pid: 77702,
      exitCode: null,
      signalCode: null,
      kill(sig) {
        signals2.push(sig ?? 'SIGTERM');
        if (!sig) {
          setTimeout(() => {
            child2.signalCode = 'SIGTERM';
            child2.emit('exit', null, 'SIGTERM');
          }, 20);
        }
      },
      stdin: Object.assign(new EventEmitter(), { end() {} }),
    });
    const p2 = sendAntigravityMessageDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-cli',
      conversationId: 'conv-r9-posix-2',
      text: 'posix clean exit',
      binary: fakeBinary,
      signal: ac2.signal,
      platform: 'linux',
      execFileImpl: () => child2,
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    ac2.abort(new DOMException('cancelled', 'AbortError'));
    await assert.rejects(p2, err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true);
    await new Promise(resolve => setTimeout(resolve, 1_650));
    assert.deepEqual(signals2, ['SIGTERM'], 'POSIX SIGKILL escalation must be cleared when child exits');
  }
});

test('R9 C2 P1-3 & P1-4: recency knownRootMtimes eviction, olderRootCache, stopTarget capping, timeoutBackoffCache pre-stat skip, and backfillBackedOffUntil early bailout', async t => {
  const fixture = await nativeFixture(t);

  // 1. C2 P1-3a: recordKnownRoot evicts lowest mtimeMs (never letting older backfill roots evict newer active roots)
  //    and records strictly older roots in bounded olderRootCache.
  {
    const state = createAntigravityListState();
    const newerIds = [];
    for (let i = 1; i <= 200; i++) {
      const id = `91000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      newerIds.push(id);
      state.recordKnownRoot(id, 10_000 + i);
    }
    assert.equal(state.knownRootIds.size, 200);
    // Insert 15 strictly older backfill roots -> ZERO newer roots evicted; all 15 enter olderRootCache!
    const olderIds = [];
    for (let i = 1; i <= 15; i++) {
      const id = `92000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      olderIds.push(id);
      state.recordKnownRoot(id, 100 + i);
    }
    assert.equal(state.knownRootIds.size, 200);
    for (const id of newerIds) {
      assert.equal(state.knownRootIds.has(id), true, `older backfill root must never evict newer root ${id}`);
    }
    for (let i = 0; i < olderIds.length; i++) {
      assert.equal(state.olderRootCache.get(olderIds[i])?.mtimeMs, 101 + i);
    }
    // Insert 1 brand-new root newer than all 200 -> evicts ONLY the lowest-mtime entry (newerIds[0], mtime 10_001) into olderRootCache!
    const newestId = '93000000-0000-4000-8000-000000000001';
    state.recordKnownRoot(newestId, 99_999);
    assert.equal(state.knownRootIds.size, 200);
    assert.equal(state.knownRootIds.has(newestId), true);
    assert.equal(state.knownRootIds.has(newerIds[0]), false, 'lowest-mtime root must be evicted when a newer root arrives');
    assert.equal(state.knownRootIds.has(newerIds[1]), true);
    assert.equal(state.olderRootCache.get(newerIds[0])?.mtimeMs, 10_001);
  }

  // 2. C2 P1-3b & P1-3c: >200 historical roots on disk + backfill + mtime invalidation + mustCheckCount stopTarget cap & fallback.
  {
    const appData = path.join(fixture.root, 'r9-p1-3-disk');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const baseSec = Math.floor(Date.now() / 1000) - 500;
    const allIds = [];
    const mtimeById = new Map();
    for (let i = 1; i <= 212; i++) {
      const id = `94000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      allIds.push(id);
      const file = path.join(convDir, `${id}.db`);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, baseSec + i, baseSec + i);
      mtimeById.set(id, fs.lstatSync(file).mtimeMs);
    }
    const archivedSet = new Set();
    const probed = [];
    const server = await mockConnectServer(t, ({ url, json }, _req, res) => {
      if (url === '/product.v1.ConversationService/GetConversation') {
        probed.push(json.conversationId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: json.conversationId,
            annotations: { title: `Root ${json.conversationId.slice(-3)}`, archived: archivedSet.has(json.conversationId) },
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date((baseSec + Number(json.conversationId.slice(-3))) * 1000).toISOString() },
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });

    const listState = createAntigravityListState();
    listState.boundConversationsDir = convDir;
    listState.preferDiskIndexUntil = performance.now() + 60_000;
    // Seed the newest 200 roots (indices 12..211, IDs 13..212) into knownRootIds.
    for (let i = 12; i < 212; i++) {
      listState.recordKnownRoot(allIds[i], mtimeById.get(allIds[i]));
    }
    assert.equal(listState.knownRootIds.size, 200);

    // Backfill discovers the 12 older historical roots (IDs 1..12) into olderRootCache without evicting any of the 200 newer roots!
    const bf1 = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      listState,
      maxProbes: 50,
      yieldMs: 0,
    });
    assert.equal(bf1.scanned, 12);
    assert.equal(bf1.remaining, 0);
    assert.equal(listState.knownRootIds.size, 200);
    assert.equal(listState.knownRootIds.has(allIds[211]), true, 'newest root must not be evicted by historical backfill');
    assert.equal(listState.olderRootCache.size, 12);

    // Immediate second backfill does 0 RPCs (no endless re-probing of >200 historical roots!).
    probed.length = 0;
    const bf2 = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      listState,
      maxProbes: 50,
      yieldMs: 0,
    });
    assert.equal(bf2.scanned, 0);
    assert.equal(probed.length, 0, 'cached olderRootCache entries must not be endlessly re-probed');

    // Foreground scan with limit=5 (stopTarget=10) probes ONLY top 10 known roots (NOT all 200!), with hasMoreUncached:false!
    probed.length = 0;
    let warmMetrics = null;
    const warmRes = await listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      limit: 5,
      env: { ANTIGRAVITY_APP_DATA_DIR: appData },
      listState,
      concurrency: 1,
      onMetrics: m => { warmMetrics = m; },
    });
    assert.equal(probed.length, 10, `expected only stopTarget=10 known roots probed, got ${probed.length}`);
    assert.equal(warmRes.conversations.length, 5);
    assert.deepEqual(warmRes.warnings, []);
    assert.equal(warmMetrics?.hasMoreUncached, false);

    // Archive 4 of the top 10 known roots -> scan falls back into olderKnownEntries behind mustCheckCount to reach stopTarget=10!
    for (let i = 208; i < 212; i++) archivedSet.add(allIds[i]);
    probed.length = 0;
    const fallbackRes = await listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      limit: 5,
      env: { ANTIGRAVITY_APP_DATA_DIR: appData },
      listState,
      concurrency: 1,
    });
    assert.equal(probed.length, 14, `expected 10 top + 4 olderKnownEntries fallback probes, got ${probed.length}`);
    assert.equal(fallbackRes.conversations.length, 5);
    assert.equal(fallbackRes.conversations[0].conversation_id, allIds[207]);
    assert.deepEqual(fallbackRes.warnings, []);

    // Touch an olderRootCache file (allIds[0]) to a newer mtime -> backfill recovers the 4 freed slots (since 4 roots were archived,
    // dropping knownRootIds from 200 to 196) including allIds[0], then stops skipping once knownRootIds refills to 200!
    assert.equal(listState.knownRootIds.size, 196);
    const revivedFile = path.join(convDir, `${allIds[0]}.db`);
    fs.utimesSync(revivedFile, baseSec + 400, baseSec + 400);
    probed.length = 0;
    const bf3 = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      listState,
      maxProbes: 50,
      yieldMs: 0,
    });
    assert.equal(bf3.scanned, 4, 'backfill must recover 4 olderRootCache entries to refill knownRootIds from 196 to 200');
    assert.equal(listState.knownRootIds.size, 200);
    assert.equal(listState.knownRootIds.has(allIds[0]), true, 'modified olderRootCache file must invalidate and promote into knownRootIds');

    // Now that knownRootIds is full (200), touching another olderRootCache file (allIds[1]) scans ONLY that 1 invalidated entry!
    const revivedFile2 = path.join(convDir, `${allIds[1]}.db`);
    fs.utimesSync(revivedFile2, baseSec + 401, baseSec + 401);
    probed.length = 0;
    const bf4 = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-3',
      listState,
      maxProbes: 50,
      yieldMs: 0,
    });
    assert.equal(bf4.scanned, 1);
    assert.deepEqual(probed, [allIds[1]]);
    assert.equal(listState.knownRootIds.has(allIds[1]), true);
  }

  // 3. C2 P1-4: hasMoreUncached excludes backedOffCount while partial preserves stale snapshot;
  //    backfill skips timeoutBackoffCache BEFORE fs.promises.lstat; backfillBackedOffUntil bails out early with 0 readdir/lstat/RPCs!
  {
    const appData = path.join(fixture.root, 'r9-p1-4-backoff');
    const convDir = path.join(appData, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const stalledA = '95000000-0000-4000-8000-000000000001';
    const stalledB = '95000000-0000-4000-8000-000000000002';
    const otherC = '95000000-0000-4000-8000-000000000003';
    for (const id of [stalledA, stalledB, otherC]) {
      fs.writeFileSync(path.join(convDir, `${id}.db`), '');
    }
    let getCalls = 0;
    const server = await mockConnectServer(t, ({ url, json }, _req, res) => {
      if (url === '/product.v1.ConversationService/GetConversation') {
        getCalls++;
        if (json.conversationId === stalledA || json.conversationId === stalledB) {
          res.writeHead(408, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'deadline_exceeded' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: { id: json.conversationId, metadata: { parentConversationId: 'parent' }, state: { runState: 'RUN_STATE_IDLE' } },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });

    // 3a. Split hasProbeableUncached vs partial: all remaining files backed off -> hasMoreUncached: false, partial: true, stale snapshot returned!
    const state = createAntigravityListState();
    state.boundConversationsDir = convDir;
    state.preferDiskIndexUntil = performance.now() + 60_000;
    state.lastSnapshot = { conversations: [{ conversation_id: stalledA, title: 'Snap', status: 'idle' }], capturedAt: performance.now() };
    for (const id of [stalledA, stalledB]) {
      state.timeoutBackoffCache.set(id, { mtimeMs: fs.lstatSync(path.join(convDir, `${id}.db`)).mtimeMs, checkedAt: performance.now() });
    }
    let metrics = null;
    const res = await listAntigravityConversationsDirect({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-4',
      limit: 10,
      env: { ANTIGRAVITY_APP_DATA_DIR: appData },
      listState: state,
      onMetrics: m => { metrics = m; },
    });
    assert.equal(metrics?.hasMoreUncached, false, 'backed-off-only scan must report hasMoreUncached: false');
    assert.equal(metrics?.partial, true, 'backed-off-only scan must keep partial: true so stale snapshot is preserved');
    assert.deepEqual(res.warnings, [ANTIGRAVITY_STALE_LIST_WARNING]);
    assert.deepEqual(res.conversations.map(c => c.conversation_id), [stalledA]);

    // 3b. shouldSkipBeforeStat skips timeoutBackoffCache entries BEFORE fs.promises.lstat!
    const stattedPaths = new Set();
    const origLstat = fs.promises.lstat;
    const mockLstat = t.mock.method(fs.promises, 'lstat', (target, opts) => {
      stattedPaths.add(path.resolve(String(target)));
      return origLstat(target, opts);
    });
    try {
      const bfSkip = await backfillAntigravityDiskIndex({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-p1-4',
        listState: state,
        maxProbes: 10,
        yieldMs: 0,
      });
      assert.equal(bfSkip.scanned, 0);
      assert.equal(stattedPaths.has(path.resolve(path.join(convDir, `${stalledA}.db`))), false, 'timeoutBackoffCache entry must skip before lstat');
      assert.equal(stattedPaths.has(path.resolve(path.join(convDir, `${stalledB}.db`))), false, 'timeoutBackoffCache entry must skip before lstat');
    } finally {
      mockLstat.mock.restore();
    }

    // 3c. Backfill hitting maxConsecutiveTimeouts records backfillBackedOffUntil and bails out early with 0 readdir/lstat/RPCs!
    state.timeoutBackoffCache.clear();
    const bfTrip = await backfillAntigravityDiskIndex({
      lsAddress: server.lsAddress,
      csrfToken: 'csrf-r9-p1-4',
      listState: state,
      maxProbes: 10,
      yieldMs: 0,
      maxConsecutiveTimeouts: 1,
    });
    assert.equal(bfTrip.backedOff, true);
    assert.ok(state.backfillBackedOffUntil > performance.now(), 'backfill backoff must record backfillBackedOffUntil');

    let readdirCalls = 0;
    const origReaddir = fs.promises.readdir;
    const mockReaddir = t.mock.method(fs.promises, 'readdir', (...args) => {
      readdirCalls++;
      return origReaddir(...args);
    });
    const prevGetCalls = getCalls;
    try {
      const bfEarly = await backfillAntigravityDiskIndex({
        lsAddress: server.lsAddress,
        csrfToken: 'csrf-r9-p1-4',
        listState: state,
        maxProbes: 10,
        yieldMs: 0,
      });
      assert.deepEqual(bfEarly, { scanned: 0, remaining: 0, backedOff: true });
      assert.equal(readdirCalls, 0, 'early backfill bailout must not re-scan directory');
      assert.equal(getCalls, prevGetCalls, 'early backfill bailout must make 0 RPC calls');
    } finally {
      mockReaddir.mock.restore();
    }
  }
});

test('R10 C2 P2-4: hasRecoverableOlderRoots marks partial + hasMoreUncached when archived known roots drop below stopTarget, and backfill recovers olderRootCache entries', async t => {
  const fixture = await nativeFixture(t);
  const appData = path.join(fixture.root, 'r10-recoverable-older');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const baseSec = Math.floor(Date.now() / 1000) - 500;

  // 10 known roots (all will become archived during foreground scan) + 4 older roots cached in olderRootCache.
  const knownIds = [];
  const olderIds = [];
  const mtimeById = new Map();
  for (let i = 1; i <= 4; i++) {
    const id = `96000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    olderIds.push(id);
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, baseSec + i, baseSec + i);
    mtimeById.set(id, fs.lstatSync(file).mtimeMs);
  }
  for (let i = 1; i <= 10; i++) {
    const id = `97000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    knownIds.push(id);
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, baseSec + 100 + i, baseSec + 100 + i);
    mtimeById.set(id, fs.lstatSync(file).mtimeMs);
  }

  const archivedSet = new Set(knownIds.slice(2)); // 8 of 10 known roots archived -> knownRootIds drops to 2 (< stopTarget=10)
  const server = await mockConnectServer(t, ({ url, json }, _req, res) => {
    if (url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversation: {
          id: json.conversationId,
          annotations: { title: `Conv ${json.conversationId.slice(-2)}`, archived: archivedSet.has(json.conversationId) },
          state: { runState: 'RUN_STATE_IDLE', updateTime: new Date((baseSec + 200) * 1000).toISOString() },
        },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });

  const listState = createAntigravityListState();
  listState.boundConversationsDir = convDir;
  listState.preferDiskIndexUntil = performance.now() + 60_000;
  for (const id of knownIds) listState.recordKnownRoot(id, mtimeById.get(id));
  for (const id of olderIds) {
    listState.olderRootCache.set(id, { mtimeMs: mtimeById.get(id), checkedAt: performance.now() });
  }

  // Foreground scan with limit=5 (stopTarget=10) initially skips all 4 olderRootCache entries because knownRootIds.size===10 >= 10,
  // then archives 8 known roots so knownRootIds.size drops to 2 < 10 -> must report partial:true & hasMoreUncached:true!
  let metrics = null;
  const res = await listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'csrf-r10-older',
    limit: 5,
    env: { ANTIGRAVITY_APP_DATA_DIR: appData },
    listState,
    concurrency: 1,
    onMetrics: m => { metrics = m; },
  });
  assert.equal(listState.knownRootIds.size, 2);
  assert.equal(metrics?.hasMoreUncached, true, 'hasRecoverableOlderRoots must set hasMoreUncached: true');
  assert.equal(metrics?.partial, true, 'hasRecoverableOlderRoots must set partial: true');
  assert.deepEqual(res.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING]);

  // Backfill recovers all 4 olderRootCache roots because knownRootIds.size < MAX_KNOWN_ROOT_IDS!
  const bf = await backfillAntigravityDiskIndex({
    lsAddress: server.lsAddress,
    csrfToken: 'csrf-r10-older',
    listState,
    maxProbes: 20,
    yieldMs: 0,
  });
  assert.equal(bf.scanned, 4);
  assert.equal(listState.knownRootIds.size, 6);
  for (const id of olderIds) {
    assert.equal(listState.knownRootIds.has(id), true, `older root ${id} must be promoted back into knownRootIds`);
  }
});
