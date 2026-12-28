import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  claimAntigravityHostLsExitedOnce,
  clearAntigravityHostLsExited,
  computeLsKey,
  findLiveAntigravityHostForLs,
  getAntigravityConversation,
  getAntigravityHosts,
  inspectAntigravityHostRegistrySync,
  listAntigravityConversations,
  probeAntigravityHost,
  readAntigravityHostPins,
  resolveAntigravityTarget,
  sendToAntigravity,
  startAntigravityHostServer,
} from '../lib/providers/antigravity/host.mjs';
import { resolveAntigravityCaller } from '../lib/providers/antigravity/caller.mjs';
import {
  backfillAntigravityDiskIndex,
  createAntigravityListState,
  listAntigravityConversationsDirect,
  probeAntigravityLsHealth,
  sendAntigravityMessageDirect,
  validateCsrfToken,
} from '../lib/providers/antigravity/client.mjs';
import { antigravityProvider } from '../lib/providers/antigravity/index.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { currentTraceId, hashRef, readDiagnosticEvents, resetDiagnosticsCache, runWithDiagContext } from '../lib/diagnostics.mjs';
import { runAntigravityHostSidecar } from '../scripts/antigravity-host.mjs';
import { readProcessStart, stopProcessProbe } from '../lib/providers/claude/process.mjs';
import { nativeFixture } from './native-helpers.mjs';

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));

async function registerTestHost(t, { stateDir, lsAddress, csrfToken, respond }) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const generation = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex');
  const psk = Buffer.from(token, 'hex');
  const server = https.createServer({
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'PSK-AES128-GCM-SHA256',
    secureOptions: crypto.constants.SSL_OP_NO_TICKET,
    pskCallback: (_sock, id) => (id === generation ? psk : null),
  }, respond);
  server.on('checkContinue', respond);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lsKey = computeLsKey(lsAddress, csrfToken);
  fs.writeFileSync(path.join(stateDir, 'antigravity-host.json'), JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: server.address().port,
    generation,
    token,
    publishedAt: Date.now(),
    lsKey,
    hosts: [],
  }));
}

async function mockLsServer(t, { csrfToken, conversations }) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...conversations.values()] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const found = conversations.get(body.conversationId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: found }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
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
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) return;
    await new Promise(resolve => server.close(resolve));
  };
  t.after(close);
  return { lsAddress: `127.0.0.1:${server.address().port}`, close };
}

function rawPskRequest({ port, identity, tokenHex, method = 'POST', url = '/list', generationHeader, body = '{}', expectContinue = false }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, 'utf8');
    let responseStarted = false;
    let bodyWritten = false;
    const req = https.request({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      agent: false,
      host: '127.0.0.1',
      port,
      method,
      path: url,
      pskCallback: () => ({ identity, psk: Buffer.from(tokenHex, 'hex') }),
      checkServerIdentity: () => undefined,
      headers: {
        'Content-Type': 'application/json',
        ...(method === 'POST' ? { 'Content-Length': payload.length } : {}),
        ...(expectContinue ? { Expect: '100-continue' } : {}),
        ...(generationHeader !== undefined ? { 'X-Bridge-Generation': generationHeader } : {}),
      },
    }, res => {
      responseStarted = true;
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ statusCode: res.statusCode, text, json, bodyWritten });
      });
    });
    // A hung LS deliberately consumes the full server health budget before
    // the TLS reply. Allow a separate transport watchdog for that endpoint.
    const transportMs = 5_000;
    req.setTimeout(transportMs + (url === '/health' ? 4_500 : 0), () => req.destroy(new Error('PSK request timed out')));
    req.on('error', err => {
      if (responseStarted && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
      reject(err);
    });
    if (method === 'POST') {
      if (expectContinue) {
        req.on('continue', () => {
          if (responseStarted) return;
          bodyWritten = true;
          req.end(payload);
        });
        req.flushHeaders();
      } else {
        bodyWritten = true;
        req.end(payload);
      }
    } else {
      req.end();
    }
  });
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('Antigravity host enforces TLS 1.2 PSK, never persists LS secrets, enforces allowlist, and checks GetConversation before CLI send', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `super-secret-csrf-${crypto.randomUUID()}`;
  const logFile = path.join(fixture.root, 'host-cli.jsonl');
  const conversations = new Map([
    ['conv-idle', { conversationId: 'conv-idle', annotations: { title: 'Idle One', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['conv-running', { conversationId: 'conv-running', annotations: { title: 'Busy One', archived: false }, state: { runState: 'RUN_STATE_RUNNING' } }],
    ['conv-archived', { conversationId: 'conv-archived', annotations: { title: 'Archived One', archived: true }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host.close());

  // 1. Registry file NEVER persists ANTIGRAVITY_CSRF_TOKEN or ANTIGRAVITY_LS_ADDRESS.
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const rawRegistry = fs.readFileSync(hostFile, 'utf8');
  assert.doesNotMatch(rawRegistry, new RegExp(csrfToken));
  assert.doesNotMatch(rawRegistry, /ANTIGRAVITY_CSRF_TOKEN/);
  assert.doesNotMatch(rawRegistry, /ANTIGRAVITY_LS_ADDRESS/);
  assert.equal(rawRegistry.includes(ls.lsAddress), false, 'lsAddress must never be persisted to antigravity-host.json');
  const published = JSON.parse(rawRegistry);
  assert.equal(published.schemaVersion, 1);
  assert.equal(published.pid, process.pid);
  assert.equal(published.port, host.port);
  assert.equal(published.generation, host.generation);

  // 2. Wrong PSK key and wrong PSK identity fail TLS handshake.
  const wrongToken = '0'.repeat(32) === published.token ? 'f'.repeat(32) : '0'.repeat(32);
  await assert.rejects(rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: wrongToken,
    generationHeader: published.generation,
  }));
  await assert.rejects(rawPskRequest({
    port: host.port,
    identity: crypto.randomUUID(),
    tokenHex: published.token,
    generationHeader: published.generation,
  }));

  // 3. Valid PSK with wrong X-Bridge-Generation header is rejected with 403.
  const badGen = await rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: crypto.randomUUID(),
  });
  assert.equal(badGen.statusCode, 403);
  assert.equal(badGen.json?.reason, 'access_denied');

  // 4. Least-privilege allowlist rejects unknown routes and non-POST methods.
  const delRes = await rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    method: 'POST',
    url: '/delete',
  });
  assert.equal(delRes.statusCode, 404);

  const createRes = await rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    method: 'POST',
    url: '/CreateConversation',
  });
  assert.equal(createRes.statusCode, 404);

  const getMethodRes = await rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    method: 'GET',
    url: '/list',
  });
  assert.equal(getMethodRes.statusCode, 405);

  // 5. Dual-mode client via host proxy (env has ZERO ANTIGRAVITY_* vars).
  const probeHost = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
  assert.equal(probeHost.configured, true);
  assert.equal(probeHost.reachable, true);
  assert.equal(probeHost.mode, 'host');
  assert.equal(probeHost.binaryAvailable, true);

  const listed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {} });
  assert.deepEqual(listed.conversations.map(c => c.conversation_id).sort(), ['conv-idle', 'conv-running']);

  const got = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-running' });
  assert.equal(got.status, 'running');

  // 6. Mandatory GetConversation before CLI send: 404 & archived NEVER invoke CLI!
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-missing', text: 'do not send' }),
    err => err.reason === 'target_unavailable' && err.deliveryUnknown === false,
  );
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-archived', text: 'do not send' }),
    err => err.reason === 'target_unavailable' && err.deliveryUnknown === false,
  );
  assert.equal(readJsonl(logFile).length, 0, 'CLI must never run for 404 or archived conversations');

  // 7. Valid sends succeed via host proxy and return targetStatus.
  const sentIdle = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-idle', text: 'hello idle' });
  assert.equal(sentIdle.status, 'submitted');
  assert.equal(sentIdle.targetStatus, 'idle');

  const sentRunning = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-running', text: 'hello running' });
  assert.equal(sentRunning.status, 'submitted');
  assert.equal(sentRunning.targetStatus, 'running');
  assert.equal(readJsonl(logFile).length, 2);

  // 8. Dual-mode direct client also works with ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN.
  const directEnv = { ...process.env, ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken, FAKE_ANTIGRAVITY_LOG_FILE: logFile };
  const directProbe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: directEnv, binary });
  assert.equal(directProbe.mode, 'direct');
  assert.equal(directProbe.reachable, true);
  const directSent = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: directEnv,
    conversationId: 'conv-idle',
    text: 'hello direct',
    binary,
  });
  assert.equal(directSent.status, 'submitted');
  assert.equal(readJsonl(logFile).length, 3);

  // 9. Clean close() removes antigravity-host.json when last host exits.
  await host.close();
  assert.equal(fs.existsSync(hostFile), false);
  assert.deepEqual(await getAntigravityHosts({ stateDir: fixture.stateDir }), []);
});

test('Dead PID pruning, multi-host newest-wins failover, and partial unpublishing on close()', async t => {
  const fixture = await nativeFixture(t);
  const logFile1 = path.join(fixture.root, 'host1.jsonl');
  const logFile2 = path.join(fixture.root, 'host2.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const ls1 = await mockLsServer(t, {
    csrfToken: 'tok-1',
    conversations: new Map([
      ['conv-only-1', { conversationId: 'conv-only-1', annotations: { title: 'Only On 1' }, state: { runState: 'RUN_STATE_IDLE' } }],
      ['conv-shared', { conversationId: 'conv-shared', annotations: { title: 'Title From Host 1' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const ls2 = await mockLsServer(t, {
    csrfToken: 'tok-2',
    conversations: new Map([
      ['conv-only-2', { conversationId: 'conv-only-2', annotations: { title: 'Only On 2' }, state: { runState: 'RUN_STATE_RUNNING' } }],
      ['conv-shared', { conversationId: 'conv-shared', annotations: { title: 'Title From Host 2' }, state: { runState: 'RUN_STATE_RUNNING' } }],
    ]),
  });

  // Pre-seed a dead PID record in antigravity-host.json.
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const deadRecord = {
    schemaVersion: 1,
    pid: 2_147_483_647,
    port: 49152,
    generation: crypto.randomUUID(),
    token: 'a'.repeat(32),
    publishedAt: Date.now() - 5000,
    hosts: [],
  };
  fs.writeFileSync(hostFile, JSON.stringify(deadRecord, null, 2));
  assert.deepEqual(await getAntigravityHosts({ stateDir: fixture.stateDir }), [], 'dead PID should be filtered out');

  // Start host 1 -> dead PID pruned from disk.
  const host1 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls1.lsAddress,
    csrfToken: 'tok-1',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile1, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host1.close());

  const afterHost1 = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
  assert.equal(afterHost1.pid, process.pid);
  assert.equal(afterHost1.hosts.length, 0, 'dead PID must be pruned when publishing a new host');

  // Ensure strictly newer publishedAt for host 2.
  await delay(25);
  const host2 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls2.lsAddress,
    csrfToken: 'tok-2',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile2, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host2.close());

  // Newest live host wins in getAntigravityHosts ordering.
  const liveHosts = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(liveHosts.length, 2);
  assert.equal(liveHosts[0].generation, host2.generation);
  assert.equal(liveHosts[1].generation, host1.generation);

  // Listing merges both hosts, preferring newest host's record for conv-shared.
  const listed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {} });
  const byId = new Map(listed.conversations.map(c => [c.conversation_id, c]));
  assert.equal(byId.get('conv-shared')?.title, 'Title From Host 2');
  assert.equal(byId.get('conv-only-1')?.title, 'Only On 1');
  assert.equal(byId.get('conv-only-2')?.title, 'Only On 2');

  // GetConversation resolves newest host for shared and fails over to host 1 for conv-only-1.
  const shared = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-shared' });
  assert.equal(shared.title, 'Title From Host 2');
  const only1 = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-only-1' });
  assert.equal(only1.title, 'Only On 1');

  // Multi-host send routes conv-only-1 -> host1 and conv-only-2 -> host2.
  const sent1 = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-only-1', text: 'to host 1' });
  assert.equal(sent1.status, 'submitted');
  assert.equal(readJsonl(logFile1).length, 1);
  assert.equal(readJsonl(logFile2).length, 0);

  const sent2 = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-only-2', text: 'to host 2' });
  assert.equal(sent2.status, 'submitted');
  assert.equal(sent2.targetStatus, 'running');
  assert.equal(readJsonl(logFile2).length, 1);

  // If host 2's LS goes down, failover to host 1 still lists conv-only-1 (with a partial warning) and resolves it.
  await ls2.close();
  const degradedList = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {} });
  assert.ok(degradedList.conversations.some(c => c.conversation_id === 'conv-only-1'));
  assert.ok(degradedList.warnings.length >= 1);
  const failoverGet = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-only-1' });
  assert.equal(failoverGet.title, 'Only On 1');

  // Closing host 2 leaves host 1 published; closing host 1 deletes the registry file.
  await host2.close();
  assert.equal(fs.existsSync(hostFile), true);
  const remaining = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].generation, host1.generation);

  await host1.close();
  assert.equal(fs.existsSync(hostFile), false);
});

test('M1: oversized /send (> 512 KiB) returns clean HTTP 413 with deliveryUnknown: false (invalid_argument), not ECONNRESET/EPIPE', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-oversized-test';
  const logFile = path.join(fixture.root, 'oversized-cli.jsonl');
  const conversations = new Map([
    ['conv-1', { conversationId: 'conv-1', annotations: { title: 'Target' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host.close());

  const published = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'antigravity-host.json'), 'utf8'));
  const bigText = 'x'.repeat(600 * 1024);

  // 1. Raw PSK request with Expect: 100-continue + declared Content-Length > 512 KiB gets clean HTTP 413 without writing body.
  const declared = await rawPskRequest({
    port: host.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    method: 'POST',
    url: '/send',
    body: JSON.stringify({ conversationId: 'conv-1', text: bigText }),
    expectContinue: true,
  });
  assert.equal(declared.statusCode, 413);
  assert.equal(declared.bodyWritten, false, 'server checkContinue must reject oversized Content-Length before 100 Continue');
  assert.equal(declared.json?.ok, false);
  assert.equal(declared.json?.reason, 'invalid_argument');
  assert.equal(declared.json?.deliveryUnknown, false);

  // 2. Chunked transfer (no Content-Length header) exceeding 512 KiB mid-stream also returns clean HTTP 413 JSON
  //    (gracefully ignoring late EPIPE/ECONNRESET on macOS after the 413 response starts).
  const chunked = await new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = https.request({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      agent: false,
      host: '127.0.0.1',
      port: host.port,
      method: 'POST',
      path: '/send',
      pskCallback: () => ({ identity: published.generation, psk: Buffer.from(published.token, 'hex') }),
      checkServerIdentity: () => undefined,
      headers: {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
        'X-Bridge-Generation': published.generation,
      },
    }, res => {
      responseStarted = true;
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        req.destroy();
        resolve({ statusCode: res.statusCode, json: JSON.parse(text) });
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('chunked PSK request timed out')));
    req.on('error', err => {
      if (responseStarted && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
      reject(err);
    });
    const payload = Buffer.from(JSON.stringify({ conversationId: 'conv-1', text: bigText }), 'utf8');
    const chunkSize = 64 * 1024;
    let offset = 0;
    const pump = () => {
      while (!responseStarted && !req.destroyed && offset < payload.length) {
        const slice = payload.subarray(offset, offset + chunkSize);
        offset += slice.length;
        if (!req.write(slice)) {
          req.once('drain', pump);
          return;
        }
      }
      if (!responseStarted && !req.destroyed) req.end();
    };
    pump();
  });
  assert.equal(chunked.statusCode, 413);
  assert.equal(chunked.json?.ok, false);
  assert.equal(chunked.json?.reason, 'invalid_argument');
  assert.equal(chunked.json?.deliveryUnknown, false);

  // 3. sendToAntigravity client path rejects cleanly pre-write with invalid_argument and deliveryUnknown: false.
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-1', text: bigText }),
    err => err.reason === 'invalid_argument' && err.deliveryUnknown === false,
  );
  assert.equal(readJsonl(logFile).length, 0, 'CLI must never run for oversized /send requests');

  // 4. Valid >16 KiB UTF-8 payload exercises Expect: 100-continue -> checkContinue -> writeContinue() end-to-end.
  //    10,000 'é' characters = 20,000 UTF-8 bytes (> 16 KiB) while staying <= 16,000 UTF-16 units on Windows.
  const mediumUtf8Text = 'é'.repeat(10_000);
  const mediumSent = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: 'conv-1',
    text: mediumUtf8Text,
  });
  assert.equal(mediumSent.status, 'submitted');
  assert.equal(readJsonl(logFile).length, 1);
  assert.equal(readJsonl(logFile)[0].content, mediumUtf8Text);
});

test('Antigravity sidecar refuses invalid staged pins before publishing a host', async t => {
  const { root, stateDir } = await nativeFixture(t);
  const configUrl = path.join(root, 'staged.json');
  const env = {
    MULTI_AGENT_BRIDGE_STATE_DIR: stateDir,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
    ANTIGRAVITY_CSRF_TOKEN: 'test',
  };
  const invalidState = JSON.stringify({ mcpServers: { 'multi-agent-bridge': { env: { MULTI_AGENT_BRIDGE_STATE_DIR: 'relative' } } } });
  for (const input of ['{', '{}', invalidState, ' '.repeat(65_537), null]) {
    if (input === null) {
      fs.unlinkSync(configUrl);
      fs.mkdirSync(configUrl);
    } else {
      fs.writeFileSync(configUrl, input);
    }
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdin.destroy();
    const exit = await runAntigravityHostSidecar({ env, configUrl, stderr, stdin, argv: ['--exit-on-stdin-close'] });
    assert.equal(exit, 1);
    assert.equal(stderr.read()?.toString().trim(), 'Antigravity bridge host could not read a valid staged MCP configuration.');
  }
});

test('3-surface lsKey merge: simultaneous App LS + IDE LS merge listings and route sends to owning LS across 404s', async t => {
  const fixture = await nativeFixture(t);
  const appLog = path.join(fixture.root, 'app-surface.jsonl');
  const ideLog = path.join(fixture.root, 'ide-surface.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const appLs = await mockLsServer(t, {
    csrfToken: 'tok-app-surface',
    conversations: new Map([
      ['conv-app-only', { conversationId: 'conv-app-only', annotations: { title: 'App Conversation' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T03:00:00Z' }],
      ['conv-overlap', { conversationId: 'conv-overlap', annotations: { title: 'Older App Copy' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T01:00:00Z' }],
    ]),
  });
  const ideLs = await mockLsServer(t, {
    csrfToken: 'tok-ide-surface',
    conversations: new Map([
      ['conv-ide-only', { conversationId: 'conv-ide-only', annotations: { title: 'IDE Conversation' }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T04:00:00Z' }],
      ['conv-overlap', { conversationId: 'conv-overlap', annotations: { title: 'Newer IDE Copy' }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T05:00:00Z' }],
    ]),
  });

  const appHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: appLs.lsAddress,
    csrfToken: 'tok-app-surface',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: appLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => appHost.close());

  await delay(25);
  const ideHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ideLs.lsAddress,
    csrfToken: 'tok-ide-surface',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: ideLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => ideHost.close());

  const hosts = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(hosts.length, 2);
  assert.match(hosts[0].lsKey, /^[0-9a-f]{16}$/);
  assert.match(hosts[1].lsKey, /^[0-9a-f]{16}$/);
  assert.notEqual(hosts[0].lsKey, hosts[1].lsKey, 'distinct LS addresses must have distinct lsKeys');

  // Direct-env mode (e.g. inside App LS) merges other registered surfaces (IDE LS) and routes 404 targets to IDE LS!
  const appDirectEnv = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: appLs.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'tok-app-surface',
    FAKE_ANTIGRAVITY_LOG_FILE: appLog,
    FAKE_ANTIGRAVITY_MODE: 'ok',
  };
  const directMerged = await listAntigravityConversations({ stateDir: fixture.stateDir, env: appDirectEnv });
  const directById = new Map(directMerged.conversations.map(c => [c.conversation_id, c]));
  assert.equal(directById.get('conv-app-only')?.title, 'App Conversation');
  assert.equal(directById.get('conv-ide-only')?.title, 'IDE Conversation');
  assert.equal(directById.get('conv-overlap')?.title, 'Newer IDE Copy', 'newer updated_at wins across surfaces');

  // App can be both the direct surface and the newest sidecar while IDE owns the latest record.
  const registry = path.join(fixture.stateDir, 'antigravity-host.json');
  const published = JSON.parse(fs.readFileSync(registry));
  published.hosts[0].publishedAt = published.publishedAt + 1;
  fs.writeFileSync(registry, JSON.stringify(published));
  for (const env of [appDirectEnv, {}]) {
    const options = { stateDir: fixture.stateDir, env, conversationId: 'conv-overlap' };
    const resolved = await resolveAntigravityTarget(options);
    assert.equal(resolved.target.title, 'Newer IDE Copy');
    assert.equal(resolved.host?.generation, ideHost.generation);
    const sent = await sendToAntigravity({ ...options, text: 'latest surface', binary });
    assert.equal(sent.targetStatus, 'running');
  }
  assert.equal(readJsonl(ideLog).length, 2);
  assert.equal(readJsonl(appLog).length, 0);

  // Sending from App direct env to conv-ide-only: App LS returns 404 -> routes cleanly via IDE host!
  const crossSurfaceSend = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: appDirectEnv,
    conversationId: 'conv-ide-only',
    text: 'Cross-surface from App to IDE',
    binary,
  });
  assert.equal(crossSurfaceSend.status, 'submitted');
  assert.equal(crossSurfaceSend.targetStatus, 'running');
  assert.equal(readJsonl(ideLog).length, 3);
  assert.equal(readJsonl(appLog).length, 0);
});

test('2A-H1: listAntigravityConversations sorts merged surfaces newest-first before slicing to limit', async t => {
  const fixture = await nativeFixture(t);
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // App LS has 20 older conversations; IDE LS has 3 newer conversations plus 2 undated conversations.
  const appConvs = new Map();
  for (let i = 20; i >= 1; i--) {
    const id = `app-old-${String(i).padStart(2, '0')}`;
    const minute = String(i).padStart(2, '0');
    appConvs.set(id, {
      conversationId: id,
      annotations: { title: `App Old ${i}` },
      state: { runState: 'RUN_STATE_IDLE' },
      updatedAt: `2026-12-01T00:${minute}:00Z`,
    });
  }
  const ideConvs = new Map([
    ['ide-undated-1', { conversationId: 'ide-undated-1', annotations: { title: 'IDE Undated 1' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['ide-new-1', { conversationId: 'ide-new-1', annotations: { title: 'IDE New 1' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T10:01:00Z' }],
    ['ide-new-3', { conversationId: 'ide-new-3', annotations: { title: 'IDE New 3' }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T10:03:00Z' }],
    ['ide-new-2', { conversationId: 'ide-new-2', annotations: { title: 'IDE New 2' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T10:02:00Z' }],
    ['ide-undated-2', { conversationId: 'ide-undated-2', annotations: { title: 'IDE Undated 2' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: 'not-a-timestamp' }],
  ]);

  const ideLs = await mockLsServer(t, { csrfToken: 'tok-ide-h1', conversations: ideConvs });
  const appLs = await mockLsServer(t, { csrfToken: 'tok-app-h1', conversations: appConvs });

  // Start IDE host first (older publishedAt), then App host second (newer publishedAt -> queried first in host-proxy mode).
  const ideHost = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: ideLs.lsAddress, csrfToken: 'tok-ide-h1', binary });
  t.after(() => ideHost.close());
  await delay(25);
  const appHost = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: appLs.lsAddress, csrfToken: 'tok-app-h1', binary });
  t.after(() => appHost.close());

  // 1. Host-proxy mode with limit: 20 returns the 3 newer IDE conversations FIRST (never dropped behind 20 older App ones).
  const hostListed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 20 });
  assert.equal(hostListed.conversations.length, 20);
  assert.deepEqual(
    hostListed.conversations.slice(0, 5).map(c => c.conversation_id),
    ['ide-new-3', 'ide-new-2', 'ide-new-1', 'app-old-20', 'app-old-19'],
  );

  // 2. Direct-env mode (inside App LS) with limit: 20 ALSO returns the 3 newer IDE conversations FIRST.
  const directListed = await listAntigravityConversations({
    stateDir: fixture.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: appLs.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'tok-app-h1' },
    limit: 20,
  });
  assert.equal(directListed.conversations.length, 20);
  assert.deepEqual(
    directListed.conversations.slice(0, 5).map(c => c.conversation_id),
    ['ide-new-3', 'ide-new-2', 'ide-new-1', 'app-old-20', 'app-old-19'],
  );

  // 3. Undated/invalid-timestamp conversations appear after all finite timestamps in deterministic order.
  const allListed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 30 });
  assert.equal(allListed.conversations.length, 25);
  assert.deepEqual(
    allListed.conversations.slice(-2).map(c => c.conversation_id),
    ['ide-undated-1', 'ide-undated-2'],
  );
});

test('2A-L7: registered host record without lsKey is included in direct-env merge and routing', async t => {
  const fixture = await nativeFixture(t);
  const otherLog = path.join(fixture.root, 'no-lskey-host.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const directLs = await mockLsServer(t, {
    csrfToken: 'tok-direct-l7',
    conversations: new Map([
      ['conv-direct-l7', { conversationId: 'conv-direct-l7', annotations: { title: 'Direct L7' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T01:00:00Z' }],
    ]),
  });
  const otherLs = await mockLsServer(t, {
    csrfToken: 'tok-other-l7',
    conversations: new Map([
      ['conv-no-lskey', { conversationId: 'conv-no-lskey', annotations: { title: 'From Legacy Host Record' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T02:00:00Z' }],
    ]),
  });

  const otherHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: otherLs.lsAddress,
    csrfToken: 'tok-other-l7',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: otherLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => otherHost.close());

  // Strip lsKey from the published antigravity-host.json to simulate a registered host lacking lsKey.
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const record = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
  delete record.lsKey;
  fs.writeFileSync(hostFile, `${JSON.stringify(record, null, 2)}\n`);

  const directEnv = {
    ANTIGRAVITY_LS_ADDRESS: directLs.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'tok-direct-l7',
  };

  const merged = await listAntigravityConversations({ stateDir: fixture.stateDir, env: directEnv });
  assert.deepEqual(
    merged.conversations.map(c => c.conversation_id),
    ['conv-no-lskey', 'conv-direct-l7'],
  );

  const routed = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: directEnv,
    conversationId: 'conv-no-lskey',
    text: 'routed to host without lsKey',
    binary,
  });
  assert.equal(routed.status, 'submitted');
  assert.equal(readJsonl(otherLog).length, 1);
});

test('runAntigravityHostSidecar deduplicates live same-lsKey hosts and shuts down cleanly after 3 consecutive LS liveness failures', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-dedup-liveness-1';
  const ls1 = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      ['conv-dedup', { id: 'conv-dedup', annotations: { title: 'Dedup' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });

  // 1. Start first host via runAntigravityHostSidecar (--exit-on-stdin-close so we can control its lifetime).
  const stdin1 = new PassThrough();
  const stderr1 = new PassThrough();
  let err1 = '';
  stderr1.setEncoding('utf8').on('data', chunk => { err1 += chunk; });
  const host1Done = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: ls1.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: ['--exit-on-stdin-close'],
    stdin: stdin1,
    stderr: stderr1,
    livenessIntervalMs: 0,
  });
  t.after(async () => {
    if (!stdin1.writableEnded) stdin1.end();
    await host1Done;
  });

  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const waitStart = Date.now() + 5000;
  while (!fs.existsSync(hostFile) && Date.now() < waitStart) await delay(20);
  assert.equal(fs.existsSync(hostFile), true, `first host should publish registry: ${err1}`);
  const initialHosts = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(initialHosts.length, 1);

  // findLiveAntigravityHostForLs finds the live host for the same LS.
  const foundLive = await findLiveAntigravityHostForLs({
    stateDir: fixture.stateDir,
    lsAddress: ls1.lsAddress,
    csrfToken,
  });
  assert.equal(foundLive?.generation, initialHosts[0].generation);

  // 2. Starting a duplicate host for the SAME lsKey exits 0 immediately without adding a second entry!
  const dupStderr = new PassThrough();
  let dupOut = '';
  dupStderr.setEncoding('utf8').on('data', chunk => { dupOut += chunk; });
  const dupCode = await runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: ls1.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: dupStderr,
    livenessIntervalMs: 0,
  });
  assert.equal(dupCode, 0);
  assert.match(dupOut, /already running/i);
  const afterDupHosts = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(afterDupHosts.length, 1);
  assert.equal(afterDupHosts[0].generation, initialHosts[0].generation);

  // Cleanly stop host 1 before testing liveness shutdown.
  stdin1.end();
  assert.equal(await host1Done, 0);
  assert.equal(fs.existsSync(hostFile), false);

  // 3. Periodic liveness check: 2 failures + 1 success stays alive; 3 consecutive access_denied shuts down & unpublishes.
  let mode = 'ok';
  let probeCount = 0;
  const flakyServer = http.createServer((req, res) => {
    probeCount++;
    if (mode === '401' || (mode === 'flaky2' && probeCount <= 2)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise(resolve => flakyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => flakyServer.close(() => resolve())));
  const flakyAddr = `127.0.0.1:${flakyServer.address().port}`;

  const stderr2 = new PassThrough();
  let err2 = '';
  stderr2.setEncoding('utf8').on('data', chunk => { err2 += chunk; });
  mode = 'flaky2';
  probeCount = 0;
  let host2Finished = false;
  const host2Done = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: flakyAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-flaky-2',
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: stderr2,
    livenessIntervalMs: 35,
    livenessTimeoutMs: 1000,
    livenessFailureLimit: 3,
  }).then(code => {
    host2Finished = true;
    return code;
  });

  // Wait for 4 probes (2x 401 + 2x 200) -> host must still be alive because counter reset on 200!
  const flakyWait = Date.now() + 5000;
  while (probeCount < 4 && Date.now() < flakyWait) await delay(20);
  assert.equal(host2Finished, false, '2 transient failures followed by success must NOT shut down host');
  assert.equal(fs.existsSync(hostFile), true);

  // Now fail with 401 (access_denied) continuously -> 3 consecutive checks trigger clean shutdown & unpublish!
  mode = '401';
  const code2 = await host2Done;
  assert.equal(code2, 0);
  assert.match(err2, /no longer reachable/i);
  assert.equal(fs.existsSync(hostFile), false, 'liveness shutdown must unpublish antigravity-host.json');

  // 4. Route unavailable (closed LS socket) for 3 consecutive checks ALSO triggers clean shutdown & unpublish!
  const ephemeralLs = await mockLsServer(t, { csrfToken: 'csrf-close-3', conversations: new Map() });
  const stderr3 = new PassThrough();
  let err3 = '';
  stderr3.setEncoding('utf8').on('data', chunk => { err3 += chunk; });
  const host3Done = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: ephemeralLs.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-close-3',
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: stderr3,
    livenessIntervalMs: 35,
    livenessTimeoutMs: 1000,
    livenessFailureLimit: 3,
  });

  const wait3 = Date.now() + 5000;
  while (!fs.existsSync(hostFile) && Date.now() < wait3) await delay(20);
  assert.equal(fs.existsSync(hostFile), true);
  await ephemeralLs.close();

  const code3 = await host3Done;
  assert.equal(code3, 0);
  assert.match(err3, /no longer reachable/i);
  assert.equal(fs.existsSync(hostFile), false, 'LS disconnect shutdown must unpublish antigravity-host.json');
});

test('runAntigravityHostSidecar exits 0 and removes antigravity-host.json cleanly when stderr pipe is destroyed before LS shutdown (EPIPE guard)', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-epipe-${crypto.randomUUID()}`;
  const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
  const hostModuleUrl = new URL('../scripts/antigravity-host.mjs', import.meta.url).href;
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runAntigravityHostSidecar } from ${JSON.stringify(hostModuleUrl)};
       process.exitCode = await runAntigravityHostSidecar({ livenessIntervalMs: 35, livenessTimeoutMs: 1000, livenessFailureLimit: 2 });`,
    ],
    {
      env: {
        ...process.env,
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  // Wait until the child host has published antigravity-host.json.
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(hostFile) && child.exitCode === null && Date.now() < deadline) await delay(20);
  assert.equal(fs.existsSync(hostFile), true, 'child host should publish antigravity-host.json');

  // Close the read end of the child's stderr pipe so subsequent stderr.write triggers async EPIPE!
  child.stderr.destroy();
  await delay(50);

  // Shut down the mock LS so liveness checks hit livenessFailureLimit and write to the broken stderr pipe.
  await ls.close();

  const [exitCode, exitSignal] = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sidecar child did not exit in time after LS close')), 10_000);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]); });
    child.once('error', err => { clearTimeout(timer); reject(err); });
  });

  assert.equal(exitSignal, null);
  assert.equal(exitCode, 0, 'broken stderr pipe must not crash sidecar with unhandled EPIPE');
  assert.equal(fs.existsSync(hostFile), false, 'sidecar must cleanly remove antigravity-host.json on exit');
});

test('runAntigravityHostSidecar does not emit uncaught EPIPE on immediate fast return with broken stderr pipe', async t => {
  const hostModuleUrl = new URL('../scripts/antigravity-host.mjs', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runAntigravityHostSidecar } from ${JSON.stringify(hostModuleUrl)};
       process.on('uncaughtException', err => {
         process.stdout.write('UNCAUGHT:' + (err?.code ?? err?.message ?? 'unknown') + '\\n');
         process.exit(99);
       });
       process.stdin.once('data', async () => {
         const code = await runAntigravityHostSidecar({ env: {} });
         setImmediate(() => {
           setImmediate(() => {
             process.stdout.write('CLEAN:' + code + ':LISTENERS:' + process.stderr.listenerCount('error') + '\\n');
             process.exitCode = code === 1 ? 42 : code;
           });
         });
       });`,
    ],
    {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });

  // Destroy stderr read end BEFORE the child writes its fast-return error message so
  // dispose() runs synchronously right after stderr.write() and before nextTick EPIPE.
  child.stderr.destroy();
  await delay(50);
  child.stdin.write('go\n');
  child.stdin.end();

  const [exitCode, exitSignal] = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fast-return child did not exit in time')), 10_000);
    child.once('close', (code, signal) => { clearTimeout(timer); resolve([code, signal]); });
    child.once('error', err => { clearTimeout(timer); reject(err); });
  });

  assert.equal(exitSignal, null);
  assert.equal(exitCode, 42, `expected clean mapped exit 42 (not uncaught 99/1); stdout=${JSON.stringify(stdout)}`);
  assert.match(stdout, /CLEAN:1:LISTENERS:0/, 'clean fast return must survive EPIPE tick and detach stderr error listener');
});

test('releaseOwnCwd releases Windows plugin directory lock so an atomic rename succeeds while the server is running', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await nativeFixture(t);
  const pluginDir = path.join(fixture.root, 'staged-plugin');
  const renamedDir = path.join(fixture.root, 'staged-plugin-backup');
  fs.mkdirSync(path.join(pluginDir, 'scripts'), { recursive: true });
  const entryPointUrl = new URL('../lib/entry-point.mjs', import.meta.url).href;

  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import path from 'node:path';
       import { pathToFileURL } from 'node:url';
       import { releaseOwnCwd } from ${JSON.stringify(entryPointUrl)};
       releaseOwnCwd(pathToFileURL(path.join(process.cwd(), 'scripts', 'mcp.mjs')).href);
       process.stdout.write('READY:' + process.cwd() + '\\n');
       process.stdin.resume();`,
    ],
    {
      cwd: pluginDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  const readyLine = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('Child did not become ready in time')), 10_000);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl >= 0) { clearTimeout(timer); resolve(out.slice(0, nl)); }
    });
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Child exited early (${code}): ${out}`)); });
  });

  assert.equal(readyLine.startsWith('READY:'), true);
  assert.notEqual(readyLine.slice('READY:'.length).toLowerCase(), pluginDir.toLowerCase(), 'cwd must move out of pluginDir');

  // While the child is STILL RUNNING, renaming its original cwd directory must succeed without EBUSY!
  fs.renameSync(pluginDir, renamedDir);
  assert.equal(fs.existsSync(renamedDir), true);
  assert.equal(fs.existsSync(pluginDir), false);
  child.stdin.end();
});

test('Antigravity host coalesces concurrent /list requests into one LS RPC and keeps surviving waiters alive on caller abort', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-coalesce-${crypto.randomUUID()}`;
  let listCalls = 0;
  let releaseList;
  const listGate = new Promise(resolve => { releaseList = resolve; });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        listCalls++;
        await listGate;
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversations: [
            { conversationId: 'ag-c1', annotations: { title: 'C1' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-09T12:00:00Z' } },
            { conversationId: 'ag-c2', annotations: { title: 'C2' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-09T11:00:00Z' } },
            { conversationId: 'ag-c3', annotations: { title: 'C3' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-09T10:00:00Z' } },
          ],
        }));
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    releaseList();
    return new Promise(resolve => server.close(resolve));
  });
  const lsAddress = `127.0.0.1:${server.address().port}`;

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => host.close());

  const abortCaller1 = new AbortController();
  // Start caller 1 (limit 100) first and wait until it reaches the mock LS so inFlightList.limit === 100 is guaranteed.
  const p1 = listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 100, signal: abortCaller1.signal });
  const waitStart = Date.now();
  while (listCalls < 1 && Date.now() - waitStart < 3000) await delay(15);
  assert.equal(listCalls, 1, 'caller 1 must start one upstream ListConversations RPC');

  // Now launch callers 2 (limit 2) and 3 (limit 100) and give their local TLS requests time to join coalescedList.
  const p2 = listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 2 });
  const p3 = listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 100 });
  await delay(250);
  assert.equal(listCalls, 1, 'all 3 concurrent callers must coalesce onto one upstream ListConversations RPC');

  // Aborting caller 1 must NOT abort the shared upstream RPC while callers 2 and 3 are still waiting.
  abortCaller1.abort(new Error('caller 1 cancelled'));
  await assert.rejects(p1);
  await delay(30);
  releaseList();

  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(listCalls, 1, 'still only one upstream LS RPC should have executed');
  assert.equal(r2.conversations.length, 2, 'coalesced caller with smaller limit must receive sliced result');
  assert.equal(r3.conversations.length, 3, 'coalesced caller with larger limit must receive full result');
});

test('Wave 1B: listFromHostGroups runs distinct lsKey groups in parallel, preserves newest-host tie-break order, and forwards budgetMs', async t => {
  const fixture = await nativeFixture(t);
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const makeDelayedLs = async (token, delayMs, convs) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          await delay(delayMs);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: convs }));
          return;
        }
        res.writeHead(404).end('{}');
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `127.0.0.1:${server.address().port}`;
  };

  // Older host answers FASTER (50ms), newer host answers SLOWER (250ms), both run in parallel!
  const lsOld = await makeDelayedLs('tok-par-old', 50, [
    { conversationId: 'conv-tie', annotations: { title: 'From Older Faster Host' }, state: { runState: 'RUN_STATE_IDLE' } },
    { conversationId: 'conv-old', annotations: { title: 'Old Only' }, state: { runState: 'RUN_STATE_IDLE' } },
  ]);
  const lsNew = await makeDelayedLs('tok-par-new', 250, [
    { conversationId: 'conv-tie', annotations: { title: 'From Newer Slower Host' }, state: { runState: 'RUN_STATE_IDLE' } },
    { conversationId: 'conv-new', annotations: { title: 'New Only' }, state: { runState: 'RUN_STATE_IDLE' } },
  ]);

  const hostOld = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: lsOld, csrfToken: 'tok-par-old', binary, env: {} });
  t.after(() => hostOld.close());
  await delay(25);
  const hostNew = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: lsNew, csrfToken: 'tok-par-new', binary, env: {} });
  t.after(() => hostNew.close());

  const call = startCall({ deadlineMs: 10_000 });
  t.after(() => call.dispose());
  const started = Date.now();
  const listed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 20, signal: call.signal });
  const elapsed = Date.now() - started;

  const byId = new Map(listed.conversations.map(c => [c.conversation_id, c]));
  assert.equal(byId.get('conv-tie')?.title, 'From Newer Slower Host', 'newest host group must still win tie-break despite responding slower');
  assert.equal(byId.get('conv-old')?.title, 'Old Only');
  assert.equal(byId.get('conv-new')?.title, 'New Only');
  assert.ok(elapsed < 2_500, `parallel host listing should finish promptly, took ${elapsed}ms`);
});

test('Wave 1B: resolveAntigravityTarget + sendToAntigravity(preferredHost) skips redundant multi-host scan and fails over once on pre-write death', async t => {
  const fixture = await nativeFixture(t);
  const log1 = path.join(fixture.root, 'pref-1.jsonl');
  const log2 = path.join(fixture.root, 'pref-2.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let getCount1 = 0;
  let getCount2 = 0;
  const makeCountingLs = async (token, convs, onGet) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.headers['x-antigravity-csrf-token'] !== token) {
          res.writeHead(401).end(JSON.stringify({ code: 'unauthenticated' }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          onGet(body.conversationId);
          const found = convs.get(body.conversationId);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'not_found' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: found }));
          return;
        }
        res.writeHead(404).end('{"code":"unimplemented"}');
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `127.0.0.1:${server.address().port}`;
  };

  const convA = { conversationId: 'conv-host-1', annotations: { title: 'Host 1 Chat' }, state: { runState: 'RUN_STATE_IDLE' } };
  const convShared = { conversationId: 'conv-failover', annotations: { title: 'Failover Chat' }, state: { runState: 'RUN_STATE_RUNNING' } };
  const ls1 = await makeCountingLs('tok-pref-1', new Map([['conv-host-1', convA], ['conv-failover', convShared]]), () => { getCount1++; });
  const ls2 = await makeCountingLs('tok-pref-2', new Map([['conv-failover', convShared]]), () => { getCount2++; });

  const host1 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls1,
    csrfToken: 'tok-pref-1',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log1, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host1.close());
  await delay(25);
  const host2 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls2,
    csrfToken: 'tok-pref-2',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log2, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host2.close());

  // 1. resolveAntigravityTarget finds conv-host-1 on host1 and returns { target, host }.
  const resolved = await resolveAntigravityTarget({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-host-1' });
  assert.equal(resolved.target.conversation_id, 'conv-host-1');
  assert.equal(resolved.host?.generation, host1.generation);

  // 2. Passing preferredHost sends straight to host1 WITHOUT probing host2 again!
  getCount1 = 0;
  getCount2 = 0;
  const sent = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: 'conv-host-1',
    text: 'direct to preferredHost',
    preferredHost: resolved.host,
  });
  assert.equal(sent.status, 'submitted');
  assert.equal(getCount2, 0, 'preferredHost must skip redundant getFromHostGroups probe on host2');
  assert.equal(getCount1, 1, 'host1 /send still performs its single mandatory pre-write GetConversation');
  assert.equal(readJsonl(log1).length, 1);

  // 3. If preferredHost dies pre-write (unreachableHost: true), sendToAntigravity falls back once to surviving host1!
  const resolvedFailover = await resolveAntigravityTarget({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-failover' });
  assert.equal(resolvedFailover.host?.generation, host2.generation);
  await host2.close();

  const failedOver = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: 'conv-failover',
    text: 'failover after preferredHost died',
    preferredHost: resolvedFailover.host,
  });
  assert.equal(failedOver.status, 'submitted');
  assert.equal(failedOver.targetStatus, 'running');
  assert.equal(readJsonl(log1).length, 2);
});

test('Wave 1B: host /health, probeAntigravityHost direct, warmList abort on /send, and sidecar protocol_incompatible shutdown', async t => {
  const fixture = await nativeFixture(t);
  const logFile = path.join(fixture.root, 'priority-cli.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const appData = path.join(fixture.root, 'warm-app');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const rootId = 'eeeeeeee-0000-4000-8000-000000000001';
  fs.writeFileSync(path.join(convDir, `${rootId}.db`), '');
  for (let i = 2; i <= 35; i++) {
    fs.writeFileSync(path.join(convDir, `eeeeeeee-0000-4000-8000-${String(i).padStart(12, '0')}.db`), '');
  }

  let mode = 'hang_list';
  const timers = new Set();
  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (mode === 'port_reused_html') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html>not antigravity</html>');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (body.conversationId === rootId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: {
              id: rootId,
              annotations: { title: 'Live Root' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T12:00:00Z' },
            },
          }));
          return;
        }
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'not_found' }));
          }
        }, 40);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return new Promise(resolve => ls.close(resolve));
  });
  const lsAddress = `127.0.0.1:${ls.address().port}`;
  const csrfToken = 'csrf-wave1b-health';

  // 1. Direct probeAntigravityHost succeeds even when ListConversations hangs!
  const directProbe = await probeAntigravityHost({
    stateDir: fixture.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
    binary,
  });
  assert.equal(directProbe.reachable, true);
  assert.equal(directProbe.mode, 'direct');

  // 2. Host /health succeeds even when ListConversations hangs, and incoming /send aborts warmList cleanly.
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      FAKE_ANTIGRAVITY_LOG_FILE: logFile,
      FAKE_ANTIGRAVITY_MODE: 'ok',
    },
  });
  t.after(() => host.close());

  const warmPromise = host.warmList();
  const sent = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: rootId, text: 'priority send' });
  assert.equal(sent.status, 'submitted');
  await warmPromise; // must settle cleanly without unhandled rejection after abort

  const hostProbe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
  assert.equal(hostProbe.reachable, true);
  assert.equal(hostProbe.mode, 'host');
  await host.close();

  // 3. runAntigravityHostSidecar stays alive while ListConversations hangs (via checkLsHealth), then shuts down on protocol_incompatible (port reuse)!
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const stderr = new PassThrough();
  let errText = '';
  stderr.setEncoding('utf8').on('data', chunk => { errText += chunk; });
  let finished = false;
  const sidecarDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: [],
    stdin: new PassThrough(),
    stderr,
    livenessIntervalMs: 40,
    livenessTimeoutMs: 300,
    livenessFailureLimit: 2,
  }).then(code => {
    finished = true;
    return code;
  });

  const waitPub = Date.now() + 5000;
  while (!fs.existsSync(hostFile) && Date.now() < waitPub) await delay(20);
  assert.equal(fs.existsSync(hostFile), true);
  await delay(500);
  assert.equal(finished, false, 'sidecar must stay alive when ListConversations hangs but GetConversation responds');

  // Simulate LS exiting and another HTTP server reusing the port (returns HTML 404 -> protocol_incompatible).
  mode = 'port_reused_html';
  const exitCode = await sidecarDone;
  assert.equal(exitCode, 0);
  assert.match(errText, /no longer reachable/i);
  assert.equal(fs.existsSync(hostFile), false, 'protocol_incompatible liveness failures must shut down & unpublish orphan host');
});

test('Wave 2B: hung agy send and opaque CLI failure correlate caller (host_request) and ag_host (host_precheck + cli_exec) via X-Bridge-Trace-Id with zero leaks', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `super-secret-csrf-trace-${crypto.randomUUID()}`;
  const secretMessage = 'SUPER_SECRET_MESSAGE_BODY_987654321';
  const secretTitle = 'TOP_SECRET_TITLE_11223344';
  const secretStderr = 'RAW_STDERR_SECRET_DO_NOT_LOG_778899';
  const logFile = path.join(fixture.root, 'trace-cli.jsonl');
  const scenarioFile = path.join(fixture.root, 'trace-scenario.json');
  const lsHeadersSeen = [];

  const server = http.createServer((req, res) => {
    lsHeadersSeen.push({ url: req.url, headers: { ...req.headers } });
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: body.conversationId,
            annotations: { title: secretTitle, archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      res.writeHead(404).end('{"code":"unimplemented"}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lsAddress = `127.0.0.1:${server.address().port}`;

  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'sleep', delayMs: 30_000, logFile }));
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_SCENARIO_FILE: scenarioFile },
  });
  t.after(() => host.close());

  const targetId = 'conv-hung-trace-1';
  const expectedTargetRef = hashRef('target', targetId);

  // 1. Hung agy send timed out via CallDeadlineError -> resolves to delivery_unconfirmed (BRIDGE_DEADLINE)
  //    and both caller and ag_host flush correlated spans under default warn level!
  let hungTrace;
  const ac = new AbortController();
  await assert.rejects(
    runWithDiagContext({
      stateDir: fixture.stateDir,
      env: {},
      comp: 'service',
      op: 'send',
      app: 'antigravity',
    }, async () => {
      hungTrace = currentTraceId();
      const pending = sendToAntigravity({
        stateDir: fixture.stateDir,
        env: {},
        conversationId: targetId,
        title: secretTitle,
        text: secretMessage,
        signal: ac.signal,
      });
      const waitDeadline = Date.now() + 5_000;
      while (readJsonl(logFile).length < 1 && Date.now() < waitDeadline) await delay(15);
      assert.equal(readJsonl(logFile).length, 1, 'fake CLI must have started before deadline abort');
      ac.abort(new CallDeadlineError());
      return await pending;
    }),
    err => err.reason === 'delivery_unconfirmed' && err.code === 'BRIDGE_DEADLINE' && err.deliveryUnknown === true,
  );

  // Give ag_host socket-close abort handler a moment to kill the hung child and flush diagnostics.
  let hungEvents = [];
  const flushWait = Date.now() + 5_000;
  while (Date.now() < flushWait) {
    hungEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: hungTrace, limit: 100 });
    const hasCaller = hungEvents.some(e => e.comp === 'antigravity' && e.phase === 'host_request');
    const hasHostPrecheck = hungEvents.some(e => e.comp === 'ag_host' && e.phase === 'host_precheck');
    const hasHostCli = hungEvents.some(e => e.comp === 'ag_host' && e.phase === 'cli_exec');
    if (hasCaller && hasHostPrecheck && hasHostCli) break;
    await delay(25);
  }

  assert.match(hungTrace, /^[0-9a-f]{16}$/);
  const callerHostReq = hungEvents.find(e => e.comp === 'antigravity' && e.phase === 'host_request');
  const hostPrecheck = hungEvents.find(e => e.comp === 'ag_host' && e.phase === 'host_precheck');
  const hostCliExec = hungEvents.find(e => e.comp === 'ag_host' && e.phase === 'cli_exec');
  assert.ok(callerHostReq, `expected caller host_request span; got ${JSON.stringify(hungEvents)}`);
  assert.ok(hostPrecheck, `expected ag_host host_precheck span; got ${JSON.stringify(hungEvents)}`);
  assert.ok(hostCliExec, `expected ag_host cli_exec span; got ${JSON.stringify(hungEvents)}`);

  assert.equal(callerHostReq.trace, hungTrace);
  assert.equal(callerHostReq.transport, 'host');
  assert.equal(callerHostReq.host_pid, process.pid);
  assert.equal(callerHostReq.ok, false);
  assert.equal(callerHostReq.wrote, true);
  assert.equal(callerHostReq.delivered, 'unknown');
  assert.equal(callerHostReq.detail, 'host_http_timeout');

  assert.equal(hostPrecheck.trace, hungTrace);
  assert.equal(hostPrecheck.op, 'host_request');
  assert.equal(hostPrecheck.ok, true);
  assert.equal(hostPrecheck.target_ref, expectedTargetRef);

  assert.equal(hostCliExec.trace, hungTrace);
  assert.equal(hostCliExec.op, 'host_request');
  assert.equal(hostCliExec.ok, false);
  assert.equal(hostCliExec.cli_kind, 'agy');
  assert.equal(hostCliExec.wrote, true);
  assert.equal(hostCliExec.killed, true);
  assert.equal(hostCliExec.target_ref, expectedTargetRef);
  assert.equal(hostCliExec.delivered, 'unknown');

  // 2. Opaque non-zero CLI failure (delivery_unconfirmed) also correlates caller & ag_host with stderr_class and zero raw stderr!
  fs.writeFileSync(scenarioFile, JSON.stringify({
    mode: 'opaque_error',
    exitCode: 7,
    stderr: secretStderr,
    logFile,
  }));
  let opaqueTrace;
  await assert.rejects(
    runWithDiagContext({
      stateDir: fixture.stateDir,
      env: {},
      comp: 'service',
      op: 'send',
      app: 'antigravity',
    }, () => {
      opaqueTrace = currentTraceId();
      return sendToAntigravity({
        stateDir: fixture.stateDir,
        env: {},
        conversationId: targetId,
        title: secretTitle,
        text: secretMessage,
      });
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  const opaqueEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: opaqueTrace, limit: 100 });
  const opaqueCaller = opaqueEvents.find(e => e.comp === 'antigravity' && e.phase === 'host_request');
  const opaquePrecheck = opaqueEvents.find(e => e.comp === 'ag_host' && e.phase === 'host_precheck');
  const opaqueCli = opaqueEvents.find(e => e.comp === 'ag_host' && e.phase === 'cli_exec');
  assert.ok(opaqueCaller && opaquePrecheck && opaqueCli, `expected correlated opaque failure spans; got ${JSON.stringify(opaqueEvents)}`);
  assert.equal(opaqueCaller.http_status, 500);
  assert.equal(opaqueCaller.reason, 'delivery_unconfirmed');
  assert.equal(opaqueCaller.wrote, true);
  assert.equal(opaqueCli.exit_code, 7);
  assert.equal(opaqueCli.stderr_class, 'other');
  assert.equal(opaqueCli.detail, 'cli_nonzero_exit');
  assert.ok(opaqueCli.stderr_bytes >= Buffer.byteLength(secretStderr, 'utf8'));

  // 3. Verify X-Bridge-Trace-Id was NEVER sent to the external Antigravity LS!
  assert.ok(lsHeadersSeen.length >= 2);
  for (const seen of lsHeadersSeen) {
    assert.equal(Object.hasOwn(seen.headers, 'x-bridge-trace-id'), false, `X-Bridge-Trace-Id must NEVER be sent to external LS (${seen.url})`);
  }

  // 4. Verify ZERO secrets, message text, titles, raw stderr, or local paths appear in diagnostic JSONL files on disk!
  const diagDir = path.join(fixture.stateDir, 'diagnostics');
  const rawDiagText = fs.readdirSync(diagDir)
    .map(name => fs.readFileSync(path.join(diagDir, name), 'utf8'))
    .join('\n');
  for (const forbidden of [csrfToken, secretMessage, secretTitle, secretStderr, lsAddress, targetId]) {
    assert.equal(rawDiagText.includes(forbidden), false, `diagnostic logs must NEVER leak ${forbidden}`);
  }
});

test('Wave 2B: slow/timed-out ListConversations correlates caller and ag_host spans, and sidecar pins MULTI_AGENT_BRIDGE_LOG with silent healthy liveness ticks', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-list-timeout-${crypto.randomUUID()}`;
  const lsHeadersSeen = [];
  const timers = new Set();

  let failHealth = false;
  const server = http.createServer((req, res) => {
    lsHeadersSeen.push({ url: req.url, headers: { ...req.headers } });
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (failHealth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        // Hold ListConversations open longer than the caller/host budget so connectRpc times out.
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ conversations: [] }));
          }
        }, 30_000);
        timer.unref?.();
        timers.add(timer);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return new Promise(resolve => server.close(resolve));
  });
  const lsAddress = `127.0.0.1:${server.address().port}`;

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => host.close());

  // 1. Timed-out ListConversations correlates caller host_request + ag_host ls_rpc + ag_host finish!
  let listTrace;
  const call = startCall({ deadlineMs: 2_200 });
  t.after(() => call.dispose());
  await assert.rejects(
    runWithDiagContext({
      stateDir: fixture.stateDir,
      env: {},
      comp: 'service',
      op: 'list_conversations',
      app: 'antigravity',
    }, () => {
      listTrace = currentTraceId();
      return listAntigravityConversations({
        stateDir: fixture.stateDir,
        env: {},
        limit: 10,
        signal: call.signal,
      });
    }),
    err => err.reason === 'route_unverified',
  );

  const listEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: listTrace, limit: 100 });
  const callerReq = listEvents.find(e => e.comp === 'antigravity' && e.phase === 'host_request');
  const hostLsRpc = listEvents.find(e => e.comp === 'antigravity' && e.op === 'host_request' && e.phase === 'ls_rpc');
  const hostFinish = listEvents.find(e => e.comp === 'ag_host' && e.op === 'host_request' && e.phase === 'finish');
  assert.ok(callerReq, `expected caller host_request span; got ${JSON.stringify(listEvents)}`);
  assert.ok(hostLsRpc, `expected ag_host ls_rpc span; got ${JSON.stringify(listEvents)}`);
  assert.ok(hostFinish, `expected ag_host finish event; got ${JSON.stringify(listEvents)}`);

  assert.equal(callerReq.trace, listTrace);
  assert.equal(callerReq.http_status, 503);
  assert.equal(callerReq.reason, 'route_unverified');
  assert.equal(hostLsRpc.trace, listTrace);
  assert.equal(hostLsRpc.detail, 'ls_rpc_timeout');
  assert.equal(hostLsRpc.ok, false);
  assert.equal(hostFinish.trace, listTrace);
  assert.equal(hostFinish.reason, 'route_unverified');
  assert.equal(hostFinish.counts?.coalesced, false);
  assert.equal(hostFinish.counts?.waiters, 1);

  for (const seen of lsHeadersSeen) {
    assert.equal(Object.hasOwn(seen.headers, 'x-bridge-trace-id'), false, 'X-Bridge-Trace-Id must NEVER be sent to external LS');
  }
  await host.close();

  // 2. Sidecar pins valid MULTI_AGENT_BRIDGE_LOG from staged config, writes 0 events on healthy liveness ticks,
  //    and emits host_start / host_liveness (on failure only) / host_stop cleanly.
  const sidecarFixture = await nativeFixture(t);
  const configDir = path.join(sidecarFixture.root, 'staged');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'mcp-source.json');
  fs.writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      'multi-agent-bridge': {
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: sidecarFixture.stateDir,
          MULTI_AGENT_BRIDGE_LOG: 'info',
        },
      },
    },
  }));

  let healthChecks = 0;
  const healthyLs = http.createServer((req, res) => {
    healthChecks++;
    if (failHealth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise(resolve => healthyLs.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => healthyLs.close(resolve)));
  const healthyAddr = `127.0.0.1:${healthyLs.address().port}`;

  const sidecarDone = runAntigravityHostSidecar({
    env: {
      ANTIGRAVITY_LS_ADDRESS: healthyAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-sidecar-diag',
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    configUrl: new URL(`file:///${configPath.replace(/\\/g, '/')}`),
    livenessIntervalMs: 35,
    livenessTimeoutMs: 500,
    livenessFailureLimit: 2,
  });

  const hostFile = path.join(sidecarFixture.stateDir, 'antigravity-host.json');
  const startWait = Date.now() + 5_000;
  while ((!fs.existsSync(hostFile) || healthChecks < 3) && Date.now() < startWait) await delay(20);
  assert.ok(healthChecks >= 3, 'healthy liveness ticks should have run');

  // Verify pinned MULTI_AGENT_BRIDGE_LOG='info' recorded host_start (started) and ZERO host_liveness events while healthy!
  const whileHealthy = readDiagnosticEvents({ stateDir: sidecarFixture.stateDir, limit: 100 });
  assert.ok(whileHealthy.some(e => e.comp === 'ag_host' && e.op === 'host_start' && e.ok === true && e.detail === 'started'));
  assert.equal(whileHealthy.some(e => e.op === 'host_liveness'), false, 'healthy liveness ticks must emit 0 events');

  // Now fail LS health -> 2 consecutive failures emit host_liveness + host_stop (ls_unreachable).
  failHealth = true;
  assert.equal(await sidecarDone, 0);

  const afterStop = readDiagnosticEvents({ stateDir: sidecarFixture.stateDir, limit: 100 });
  const livenessEvents = afterStop.filter(e => e.comp === 'ag_host' && e.op === 'host_liveness');
  assert.equal(livenessEvents.length, 2);
  assert.equal(livenessEvents[0].ok, false);
  assert.equal(livenessEvents[0].reason, 'access_denied');
  assert.equal(livenessEvents[0].counts?.consecutive_failures, 1);
  assert.equal(livenessEvents[1].counts?.consecutive_failures, 2);
  assert.ok(afterStop.some(e => e.comp === 'ag_host' && e.op === 'host_stop' && e.ok === true && e.detail === 'ls_unreachable'));
});

test('expected not_found probes on NIL_UUID health check and disk-index scan write 0 diagnostic errors while real /get not_found still logs', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  const csrfToken = `csrf-nf-${crypto.randomUUID()}`;
  const appDataDir = path.join(fixture.root, 'ag-appdata');
  const convDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const liveId = crypto.randomUUID();
  const conversations = new Map([
    [liveId, { conversationId: liveId, annotations: { title: 'Live Root' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-11T10:00:00Z' } }],
  ]);

  // Seed >30 UUID files (Rule A threshold) including stale/deleted UUIDs that return not_found.
  const baseMs = Date.now() - 100_000;
  for (let i = 0; i < 32; i++) {
    const staleId = crypto.randomUUID();
    const file = path.join(convDir, `${staleId}.pb`);
    fs.writeFileSync(file, 'stale');
    const ts = new Date(baseMs + i * 1000);
    fs.utimesSync(file, ts, ts);
  }
  const liveFile = path.join(convDir, `${liveId}.pb`);
  fs.writeFileSync(liveFile, 'live');
  const newest = new Date(baseMs + 50_000);
  fs.utimesSync(liveFile, newest, newest);

  // Put one stale file even newer than liveId so ownership probing hits not_found BEFORE finding liveId!
  const newerStaleId = crypto.randomUUID();
  const newerStaleFile = path.join(convDir, `${newerStaleId}.pb`);
  fs.writeFileSync(newerStaleFile, 'stale-head');
  const headTs = new Date(baseMs + 60_000);
  fs.utimesSync(newerStaleFile, headTs, headTs);

  let notFoundResponses = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const found = conversations.get(body.conversationId);
        if (!found) {
          notFoundResponses++;
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: found }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...conversations.values()] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lsAddress = `127.0.0.1:${server.address().port}`;

  // 1. Direct NIL_UUID health probe (when preferDiskIndexUntil is active) hits 404 not_found -> returns true with 0 diagnostic bytes.
  const listState = createAntigravityListState();
  listState.preferDiskIndexUntil = performance.now() + 60_000;
  const healthy = await runWithDiagContext(
    { stateDir: fixture.stateDir, env: {}, comp: 'ag_host', op: 'host_request', quietSuccess: true },
    () => probeAntigravityLsHealth({ lsAddress, csrfToken, listState }),
  );
  assert.equal(healthy, true);
  assert.ok(notFoundResponses >= 1, 'NIL_UUID health probe should have observed not_found');
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'healthy NIL_UUID /health probe must write 0 diagnostic files');

  // 2. Host /health and disk-index /list with stale not_found UUIDs write 0 diagnostic files.
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir, ANTIGRAVITY_LS_ADDRESS: lsAddress },
  });
  t.after(() => host.close());

  const beforeNotFound = notFoundResponses;
  const listed = await runWithDiagContext(
    { stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_conversations', app: 'antigravity' },
    () => listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 10 }),
  );
  assert.equal(listed.conversations.length, 1);
  assert.equal(listed.conversations[0].conversation_id, liveId);
  assert.ok(notFoundResponses > beforeNotFound, 'disk-index scan must have probed stale not_found UUIDs');
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'diagnostics')), false, 'healthy disk-index /list with expected not_found probes must write 0 diagnostic files');

  // 3. Genuine /get for a missing conversation STILL throws target_unavailable (notFound: true) and logs diagnostics.
  const missingId = crypto.randomUUID();
  await assert.rejects(
    runWithDiagContext(
      { stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', app: 'antigravity' },
      () => getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: missingId }),
    ),
    err => err.reason === 'target_unavailable' && err.notFound === true,
  );
  const events = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 50 });
  assert.ok(events.some(ev => ev.phase === 'ls_rpc' && ev.detail === 'ls_not_found' && ev.ok === false));
});

test('Antigravity host coalescedList does not join a shorter-budgetMs in-flight scan for a larger-budget caller', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-budget-${crypto.randomUUID()}`;
  const pendingLsResponses = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        pendingLsResponses.push(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const res of pendingLsResponses) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
    return new Promise(resolve => server.close(resolve));
  });
  const lsAddress = `127.0.0.1:${server.address().port}`;

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => host.close());

  const waitCount = async expected => {
    const deadline = Date.now() + 3000;
    while (pendingLsResponses.length < expected && Date.now() < deadline) await delay(15);
    assert.equal(pendingLsResponses.length, expected);
  };

  // 1. Caller 1 starts a short-budget (~2s) /list scan via call deadline.
  const shortDeadline = startCall({ deadlineMs: 3_000 });
  const longDeadline = startCall({ deadlineMs: 12_000 });
  const midDeadline = startCall({ deadlineMs: 6_000 });
  t.after(() => {
    shortDeadline.dispose();
    longDeadline.dispose();
    midDeadline.dispose();
  });

  const shortCall = listAntigravityConversations({
    stateDir: fixture.stateDir,
    env: {},
    limit: 20,
    signal: shortDeadline.signal,
  });
  await waitCount(1);

  // 2. Caller 2 requests the same limit with a larger budget (~11s) -> must NOT join Caller 1's shorter scan!
  const longCall = listAntigravityConversations({
    stateDir: fixture.stateDir,
    env: {},
    limit: 20,
    signal: longDeadline.signal,
  });
  await waitCount(2);

  // 3. Caller 3 requests a smaller/equal budget (~5s) -> DOES coalesce onto Caller 2's larger-budget scan!
  const midCall = listAntigravityConversations({
    stateDir: fixture.stateDir,
    env: {},
    limit: 20,
    signal: midDeadline.signal,
  });
  await delay(60);
  assert.equal(pendingLsResponses.length, 2, 'smaller-budget caller must coalesce onto the larger-budget in-flight scan');

  // Complete both LS calls (the second satisfies both Caller 2 and Caller 3).
  for (const [idx, res] of pendingLsResponses.entries()) {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [{ conversationId: `conv-budget-${idx + 1}`, annotations: { title: `Scan ${idx + 1}` }, state: { runState: 'RUN_STATE_IDLE' } }],
      }));
    }
  }

  const [r1, r2, r3] = await Promise.all([shortCall, longCall, midCall]);
  assert.equal(r1.conversations[0].conversation_id, 'conv-budget-1');
  assert.equal(r2.conversations[0].conversation_id, 'conv-budget-2');
  assert.equal(r3.conversations[0].conversation_id, 'conv-budget-2');
});

test('v2.1.1: /health version mismatch detection, backgroundIndex backfill on host, and single transient liveness timeout stays debug', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

  // 1. Live host /health returns runtimeVersion; matching host emits NO antigravity_host_version warning.
  const appData = path.join(fixture.root, 'bg-app');
  const convDir = path.join(appData, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const baseSec = Math.floor(Date.now() / 1000) - 500;
  const rootId = '66666666-6666-4666-8666-000000000001';
  const deepRootId = '66666666-6666-4666-8666-000000000002';
  const writeDb = (id, sec) => {
    const file = path.join(convDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, sec, sec);
  };
  writeDb(deepRootId, baseSec + 1);
  for (let i = 0; i < 34; i++) {
    writeDb(`77777777-7777-4777-8777-${String(i + 1).padStart(12, '0')}`, baseSec + 10 + i);
  }
  writeDb(rootId, baseSec + 100);

  let getCount = 0;
  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        getCount++;
        const id = body.conversationId;
        if (id === rootId || id === deepRootId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: {
              id,
              annotations: { title: id === rootId ? 'Top Root' : 'Deep Root' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: id === rootId ? '2026-12-17T02:00:00Z' : '2026-12-17T01:00:00Z' },
            },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id,
            metadata: { parentConversationId: rootId },
            annotations: { title: 'Sub' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;
  const csrfToken = 'csrf-v211-host';

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_APP_DATA_DIR: appData },
    backgroundIndex: true,
  });
  t.after(() => host.close());

  const probed = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
  assert.equal(probed.reachable, true);
  assert.equal(probed.hostVersion, pkgVersion);

  const matchingDoc = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: fixture.stateDir, env: {} },
    { who: { kind: 'codex', transport: 'desktop', threadId: 't1' } },
  );
  assert.equal(matchingDoc.checks.some(c => c.name === 'antigravity_host_version'), false);

  // 1b. SemVer build metadata (+codex.<build>) matches the same base version with NO false version_mismatch!
  const buildMetaDoc = await antigravityProvider.doctor(
    { signal: undefined },
    {
      stateDir: fixture.stateDir,
      env: {},
      antigravity: {
        probe: async () => ({
          configured: true,
          reachable: true,
          mode: 'host',
          hostVersion: `${pkgVersion.split('+')[0]}+codex.20261217000000`,
          binaryAvailable: true,
          detail: 'ok',
        }),
      },
    },
    { who: { kind: 'codex', transport: 'desktop', threadId: 't1' } },
  );
  assert.equal(buildMetaDoc.checks.some(c => c.name === 'antigravity_host_version'), false);

  // 2. Older or pre-2.1.1 host triggers antigravity_host_version warning with version_mismatch,
  //    facts-only check.detail (zero repair verbs), and actionable diagnosis.next_action!
  const repairVerbRe = /\b(?:restart|update|reinstall|retry|relaunch|open|run|install|start|stop|enable|check)\b/i;
  for (const staleVersion of ['2.0.0', null]) {
    const staleDoc = await antigravityProvider.doctor(
      { signal: undefined },
      {
        stateDir: fixture.stateDir,
        env: {},
        antigravity: {
          probe: async () => ({
            configured: true,
            reachable: true,
            mode: 'host',
            hostVersion: staleVersion,
            binaryAvailable: true,
            detail: 'ok',
          }),
        },
      },
      { who: { kind: 'codex', transport: 'desktop', threadId: 't1' } },
    );
    const check = staleDoc.checks.find(c => c.name === 'antigravity_host_version');
    assert.equal(check?.status, 'warning');
    assert.equal(check?.reason, 'version_mismatch');
    assert.doesNotMatch(check?.detail ?? '', repairVerbRe, `antigravity_host_version check.detail must be facts-only: ${check?.detail}`);
    assert.equal(staleDoc.diagnosis?.reason, 'version_mismatch');
    assert.match(staleDoc.diagnosis?.next_action ?? '', /restart/i);
  }

  // 3. backgroundIndex: warmList + subsequent /list resolves both top and deep roots cleanly
  //    AND detached background indexing writes ZERO debug ls_rpc spans under default warn level!
  await host.warmList();
  const listed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 10 });
  assert.deepEqual(listed.conversations.map(c => c.conversation_id), [rootId, deepRootId]);
  assert.ok(getCount > 0);
  await delay(350);
  const bgDiagEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 })
    .filter(e => e.phase === 'ls_rpc' && e.lvl === 'debug');
  assert.equal(bgDiagEvents.length, 0, `background indexer must run outside request ALS context with 0 debug ls_rpc flushes; saw ${JSON.stringify(bgDiagEvents)}`);
  await host.close();

  // 3b. A compatible host with no version field remains usable with a version warning.
  const legacyStateDir = path.join(fixture.root, 'legacy-dedup-state');
  await registerTestHost(t, {
    stateDir: legacyStateDir, lsAddress, csrfToken,
    respond(req, res) {
      req.resume();
      req.on('end', () => res.end(JSON.stringify({
        ok: true, pid: process.pid, binaryAvailable: true, lsReachable: true, callerRoles: true,
      })));
    },
  });
  const dedupStderr = new PassThrough();
  let dedupText = '';
  dedupStderr.setEncoding('utf8').on('data', chunk => { dedupText += chunk; });
  const dedupCode = await runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: legacyStateDir,
      MULTI_AGENT_BRIDGE_LOG: 'warn',
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: dedupStderr,
  });
  assert.equal(dedupCode, 0);
  assert.match(dedupText, /older than/i);
  const dedupEvents = readDiagnosticEvents({ stateDir: legacyStateDir, limit: 20 });
  assert.ok(dedupEvents.some(e => e.op === 'host_start' && e.detail === 'dedup_existing' && e.reason === 'version_mismatch'));

  // 4. Sidecar liveness: single transient timeout logs at debug (0 warn events on default warn level),
  //    2nd consecutive timeout logs at warn with consecutive_timeouts: 2!
  const livenessStateDir = path.join(fixture.root, 'liveness-warn-state');
  fs.mkdirSync(livenessStateDir, { recursive: true, mode: 0o700 });
  let healthAttempts = 0;
  const timers = new Set();
  const flakyLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        // First 3 attempts hang (causes 1st tick timeout + 2nd tick timeout), then recover on 4th+.
        healthAttempts++;
        if (healthAttempts <= 3) {
          const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
          timer.unref?.();
          timers.add(timer);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (healthAttempts <= 3) {
          const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
          timer.unref?.();
          timers.add(timer);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => flakyLs.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return new Promise(resolve => flakyLs.close(resolve));
  });

  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const sidecarDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: livenessStateDir,
      MULTI_AGENT_BRIDGE_LOG: 'warn',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${flakyLs.address().port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-flaky-liveness',
    },
    argv: ['--exit-on-stdin-close'],
    stdin,
    stderr,
    livenessIntervalMs: 80,
    livenessTimeoutMs: 70,
    livenessFailureLimit: 3,
  });

  // Wait until at least 2 consecutive liveness timeouts have occurred, then close cleanly via stdin EOF.
  const waitUntil = Date.now() + 4000;
  while (Date.now() < waitUntil) {
    const events = readDiagnosticEvents({ stateDir: livenessStateDir, limit: 50 })
      .filter(e => e.comp === 'ag_host' && e.op === 'host_liveness');
    if (events.length >= 1) break;
    await delay(40);
  }
  stdin.end();
  const code = await sidecarDone;
  assert.equal(code, 0);

  const livenessWarns = readDiagnosticEvents({ stateDir: livenessStateDir, limit: 50 })
    .filter(e => e.comp === 'ag_host' && e.op === 'host_liveness');
  assert.ok(livenessWarns.length >= 1, 'repeated consecutive transient timeouts must emit a warn event');
  assert.ok(
    livenessWarns.every(e => e.counts?.consecutive_timeouts >= 2),
    `first isolated transient timeout must stay debug (never warn); saw ${JSON.stringify(livenessWarns)}`,
  );
});

test('Direct Connect HTTP+JSON SendAgentMessage fast path, fallback matrix, strict errors, and post-write uncertainty', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-send-rpc-${crypto.randomUUID()}`;
  const logFile = path.join(fixture.root, 'fastpath-cli.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let sendMode = 'ok';
  let onSendBody = null;
  const rpcLog = [];
  const heldSockets = new Set();
  const conversations = new Map([
    ['conv-fast', { conversationId: 'conv-fast', annotations: { title: 'Fast Target', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['conv-archived', { conversationId: 'conv-archived', annotations: { title: 'Archived Target', archived: true }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      rpcLog.push({ url: req.url, headers: { ...req.headers }, body });
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'unauthenticated' }));
          return;
        }
        const found = conversations.get(body.conversationId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: found }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
        if (sendMode === 'ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (sendMode === '404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (sendMode === '501') {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (sendMode === 'unimplemented') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'unimplemented' }));
          return;
        }
        if (sendMode === '401') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'unauthenticated' }));
          return;
        }
        if (sendMode === '400') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'invalid_argument' }));
          return;
        }
        if (sendMode === 'hang') {
          heldSockets.add(req.socket);
          req.socket.once('close', () => heldSockets.delete(req.socket));
          onSendBody?.();
          return;
        }
        if (sendMode === 'drop') {
          req.socket.destroy();
          return;
        }
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const sock of heldSockets) sock.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  const lsAddress = `127.0.0.1:${server.address().port}`;

  let cliSpawns = 0;
  const spyExecFile = (cmd, args, opts, cb) => {
    cliSpawns++;
    const logLine = { cmd, args };
    fs.appendFileSync(logFile, `${JSON.stringify(logLine)}\n`);
    const recipientId = args.at(-2);
    queueMicrotask(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId } } }), ''));
    return { kill() {} };
  };

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary,
    execFileImpl: spyExecFile,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host.close());

  // 1. HTTP 200 {} succeeds via Connect RPC with 0 agy CLI spawns, after GetConversation precheck.
  rpcLog.length = 0;
  const fastResult = await sendToAntigravity({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: 'conv-fast',
    title: 'Fast Title',
    text: 'Hello over Connect RPC',
  });
  assert.equal(fastResult.status, 'submitted');
  assert.equal(fastResult.method, 'connect_rpc');
  assert.equal(fastResult.recipientId, 'conv-fast');
  assert.equal(fastResult.targetStatus, 'idle');
  assert.equal(cliSpawns, 0, 'SendAgentMessage 200 {} must spawn 0 CLI processes');
  assert.deepEqual(rpcLog.map(entry => entry.url), [
    '/product.v1.ConversationService/GetConversation',
    '/exa.language_server_pb.LanguageServerService/SendAgentMessage',
  ], 'GetConversation precheck must run immediately before SendAgentMessage');
  assert.equal(rpcLog[1].headers['x-codeium-csrf-token'], csrfToken);
  assert.equal(rpcLog[1].headers['connect-protocol-version'], '1');
  assert.deepEqual(rpcLog[1].body, {
    recipient: 'conv-fast',
    content: 'Hello over Connect RPC',
    displayTitle: 'Fast Title',
  });

  // Precheck still blocks missing/archived conversations BEFORE SendAgentMessage is called.
  rpcLog.length = 0;
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-archived', text: 'nope' }),
    err => err.reason === 'target_unavailable' && err.deliveryUnknown === false,
  );
  assert.deepEqual(rpcLog.map(entry => entry.url), ['/product.v1.ConversationService/GetConversation']);
  assert.equal(cliSpawns, 0);

  // 2. HTTP 404, 501, and Connect unimplemented transparently fall back to agy CLI.
  for (const [idx, mode] of ['404', '501', 'unimplemented'].entries()) {
    sendMode = mode;
    const res = await sendToAntigravity({
      stateDir: fixture.stateDir,
      env: {},
      conversationId: 'conv-fast',
      title: `Fallback ${mode}`,
      text: `Fallback body ${mode}`,
    });
    assert.equal(res.status, 'submitted', mode);
    assert.equal(res.method, 'agentapi', mode);
    assert.equal(cliSpawns, idx + 1, `mode ${mode} must fall back to CLI once`);
  }

  // 3. HTTP 401 fails access_denied WITHOUT CLI fallback.
  const spawnsBefore401 = cliSpawns;
  sendMode = '401';
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-fast', text: 'auth fail' }),
    err => err.reason === 'access_denied' && err.deliveryUnknown === false,
  );
  assert.equal(cliSpawns, spawnsBefore401, 'HTTP 401 must never fall back to CLI');

  // 4. HTTP 400 fails request_rejected WITHOUT CLI fallback.
  sendMode = '400';
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-fast', text: 'bad req' }),
    err => err.reason === 'request_rejected' && err.deliveryUnknown === false,
  );
  assert.equal(cliSpawns, spawnsBefore401, 'HTTP 400 must never fall back to CLI');

  // 5. Post-write hang/timeout throws deliveryUnknown: true, delivery_unconfirmed and NEVER falls back to CLI.
  sendMode = 'hang';
  const ac = new AbortController();
  const bodyArrived = new Promise(resolve => { onSendBody = resolve; });
  const directPending = sendAntigravityMessageDirect({
    lsAddress,
    csrfToken,
    conversationId: 'conv-fast',
    title: 'Hung RPC',
    text: 'may have arrived',
    binary,
    execFileImpl: spyExecFile,
    signal: ac.signal,
  });
  await bodyArrived;
  ac.abort(new CallDeadlineError());
  await assert.rejects(
    directPending,
    err => err.deliveryUnknown === true && err.reason === 'delivery_unconfirmed' && err.code === 'BRIDGE_DEADLINE',
  );
  assert.equal(cliSpawns, spawnsBefore401, 'post-write hang/timeout must NEVER fall back to CLI');

  // Post-write socket drop also throws deliveryUnknown: true, delivery_unconfirmed with 0 CLI fallback.
  sendMode = 'drop';
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress,
      csrfToken,
      conversationId: 'conv-fast',
      title: 'Dropped RPC',
      text: 'dropped after write',
      binary,
      execFileImpl: spyExecFile,
    }),
    err => err.deliveryUnknown === true && err.reason === 'delivery_unconfirmed',
  );
  assert.equal(cliSpawns, spawnsBefore401, 'post-write socket drop must NEVER fall back to CLI');
});

test('host_liveness: probeViaGetConversation probes NIL_UUID despite knownRootIds, sidecar skips busy ticks, and retries startup state_busy', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const NIL_UUID = '00000000-0000-0000-0000-000000000000';
  const activeRootId = '11111111-1111-4111-8111-111111111111';
  const csrfToken = `csrf-liveness-${crypto.randomUUID()}`;

  // 1. probeViaGetConversation always probes NIL_UUID even when knownRootIds has active conversations.
  const probedIds = [];
  let hangList = false;
  let holdSend = false;
  let releaseSend = null;
  let notifySendStarted = null;
  let countHealth = false;
  let healthProbesWhileCounting = 0;
  const timers = new Set();

  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        probedIds.push(body.conversationId);
        if (countHealth && body.conversationId === NIL_UUID) healthProbesWhileCounting++;
        if (body.conversationId === activeRootId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: {
              id: activeRootId,
              annotations: { title: 'Active Root' },
              state: { runState: 'RUN_STATE_IDLE' },
            },
          }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        if (countHealth) healthProbesWhileCounting++;
        if (hangList) {
          const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) res.end('{}'); }, 30_000);
          timer.unref?.();
          timers.add(timer);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
        if (holdSend) {
          notifySendStarted?.();
          notifySendStarted = null;
          releaseSend = () => {
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{}');
            }
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    releaseSend?.();
    for (const timer of timers) clearTimeout(timer);
    return new Promise(resolve => ls.close(resolve));
  });
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  const listState = createAntigravityListState();
  listState.recordKnownRoot(activeRootId);
  listState.preferDiskIndexUntil = performance.now() + 60_000;
  const directHealth = await probeAntigravityLsHealth({ lsAddress, csrfToken, listState });
  assert.equal(directHealth, true);
  assert.deepEqual(probedIds, [NIL_UUID], 'probeViaGetConversation must probe NIL_UUID even when knownRootIds is populated');

  // Fallback path (ListConversations times out -> probeViaGetConversation) also probes NIL_UUID.
  probedIds.length = 0;
  hangList = true;
  const fallbackState = createAntigravityListState();
  fallbackState.recordKnownRoot(activeRootId);
  const fallbackHealth = await probeAntigravityLsHealth({ lsAddress, csrfToken, listState: fallbackState, timeoutMs: 1_500 });
  assert.equal(fallbackHealth, true);
  assert.deepEqual(probedIds, [NIL_UUID]);
  hangList = false;

  // 2. host.isBusy() tracks active sends and antigravity-host.mjs skips liveness ticks while host.isBusy() is true.
  const busyStateDir = path.join(fixture.root, 'busy-sidecar-state');
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const sidecarDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: busyStateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: ['--exit-on-stdin-close'],
    stdin,
    stderr,
    livenessIntervalMs: 40,
    livenessTimeoutMs: 200,
    livenessFailureLimit: 2,
  });

  const busyHostFile = path.join(busyStateDir, 'antigravity-host.json');
  const waitReady = Date.now() + 5_000;
  while (!fs.existsSync(busyHostFile) && Date.now() < waitReady) await delay(15);
  assert.equal(fs.existsSync(busyHostFile), true);

  // Confirm liveness ticks fire while idle.
  countHealth = true;
  healthProbesWhileCounting = 0;
  const waitTick = Date.now() + 2_000;
  while (healthProbesWhileCounting < 1 && Date.now() < waitTick) await delay(20);
  assert.ok(healthProbesWhileCounting >= 1, 'liveness ticks should fire while host is idle');

  // Start a held /send so host.isBusy() becomes true.
  holdSend = true;
  const sendStarted = new Promise(resolve => { notifySendStarted = resolve; });
  const pendingSend = sendToAntigravity({
    stateDir: busyStateDir,
    env: {},
    conversationId: activeRootId,
    text: 'hold send busy',
  });
  await sendStarted;
  // Allow any tick already mid-flight before activeSends++ to settle, then verify 0 new ticks for ~6 intervals.
  await delay(50);
  healthProbesWhileCounting = 0;
  await delay(240);
  assert.equal(healthProbesWhileCounting, 0, 'sidecar must skip liveness ticks while host.isBusy() is true');

  // Complete the send -> host becomes idle -> liveness ticks resume.
  releaseSend();
  releaseSend = null;
  holdSend = false;
  const sent = await pendingSend;
  assert.equal(sent.status, 'submitted');

  const waitResumed = Date.now() + 2_000;
  while (healthProbesWhileCounting < 1 && Date.now() < waitResumed) await delay(20);
  assert.ok(healthProbesWhileCounting >= 1, 'liveness ticks must resume once host.isBusy() returns false');

  stdin.end();
  assert.equal(await sidecarDone, 0);

  // 3. antigravity-host.mjs retries transient startup state_busy lock contention and starts cleanly once lock clears.
  const retryStateDir = path.join(fixture.root, 'startup-retry-state');
  fs.mkdirSync(retryStateDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(retryStateDir, 'state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'startup-contention-holder', createdAt: Date.now() }));
  t.after(() => { try { fs.unlinkSync(lockPath); } catch {} });

  const retryStdin = new PassThrough();
  const retryStderr = new PassThrough();
  const retryDone = runWithDiagContext({
    stateDir: retryStateDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'info' },
    comp: 'ag_host',
    op: 'host_start',
    app: 'antigravity',
  }, () => runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: retryStateDir,
      MULTI_AGENT_BRIDGE_LOG: 'info',
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: ['--exit-on-stdin-close'],
    stdin: retryStdin,
    stderr: retryStderr,
    livenessIntervalMs: 5_000,
  }));

  // Wait until attempt 0 genuinely logs lock_busy (state_busy), then release state.lock so attempt 1 succeeds!
  const retryHostFile = path.join(retryStateDir, 'antigravity-host.json');
  const busyDeadline = Date.now() + 12_000;
  let sawLockBusy = false;
  while (Date.now() < busyDeadline) {
    const events = readDiagnosticEvents({ stateDir: retryStateDir, limit: 50 });
    if (events.some(ev => ev.comp === 'store' && ev.detail === 'lock_busy' && ev.reason === 'state_busy')) {
      sawLockBusy = true;
      break;
    }
    await delay(40);
  }
  assert.equal(sawLockBusy, true, 'attempt 0 must hit state_busy while state.lock is held');
  assert.equal(fs.existsSync(retryHostFile), false, 'host file must not exist while state.lock blocked attempt 0');
  fs.unlinkSync(lockPath);

  const startDeadline = Date.now() + 8_000;
  while (!fs.existsSync(retryHostFile) && Date.now() < startDeadline) await delay(25);
  assert.equal(fs.existsSync(retryHostFile), true, 'sidecar must recover from transient state_busy and publish host');

  const probedAfterRetry = await probeAntigravityHost({ stateDir: retryStateDir, env: {} });
  assert.equal(probedAfterRetry.reachable, true);
  assert.equal(probedAfterRetry.mode, 'host');

  retryStdin.end();
  assert.equal(await retryDone, 0);
  const retryEvents = readDiagnosticEvents({ stateDir: retryStateDir, limit: 50 });
  assert.ok(retryEvents.some(ev => ev.comp === 'ag_host' && ev.op === 'host_start' && ev.ok === true && ev.detail === 'started'));
});

test('R1-5/R1-7/R1-9/R1-10: busy-LS /health lsReason=route_unverified, startup retry cancellation, withStateLockAsync stateDir diagnostics, and doctor() access_denied/direct_unreachable', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const csrfToken = `csrf-r1-host-${crypto.randomUUID()}`;

  // 1. R1-5: Live host /health returns lsReason: 'route_unverified' on hung LS, probeAntigravityHost returns timeout + hostAlive: true,
  //    and doctor() returns warning + wait/retry guidance (NOT stale-host restart!).
  const heldResponses = [];
  const hungLs = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { heldResponses.push(res); });
  });
  await new Promise(resolve => hungLs.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const res of heldResponses) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
    return new Promise(resolve => hungLs.close(resolve));
  });
  const hungAddr = `127.0.0.1:${hungLs.address().port}`;
  const busyHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: hungAddr,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => busyHost.close());

  const published = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'antigravity-host.json'), 'utf8'));
  const rawHealth = await rawPskRequest({
    port: busyHost.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    url: '/health',
  });
  assert.equal(rawHealth.statusCode, 200);
  assert.equal(rawHealth.json?.ok, true);
  assert.equal(rawHealth.json?.lsReachable, false);
  assert.equal(rawHealth.json?.lsReason, 'route_unverified');
  assert.ok(heldResponses.length > 0, 'health must actually probe the unresponsive LS');

  const busyProbe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
  assert.equal(busyProbe.reachable, false);
  assert.equal(busyProbe.hostState, 'timeout');
  assert.equal(busyProbe.hostAlive, true);
  assert.equal(busyProbe.reason, 'route_unverified');
  assert.equal(
    busyProbe.detail,
    'A registered Antigravity host is alive, but its Language Server did not answer the health probe in time.',
  );

  const busyDoctor = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: fixture.stateDir, env: {} },
    { who: { kind: 'antigravity', conversationId: 'ag-busy-1' } },
  );
  assert.equal(busyDoctor.checks.find(c => c.name === 'antigravity_host')?.status, 'warning');
  assert.equal(busyDoctor.diagnosis?.reason, 'route_unverified');
  assert.match(busyDoctor.diagnosis?.next_action ?? '', /busy under load/i);
  assert.match(busyDoctor.diagnosis?.next_action ?? '', /no host restart is needed/i);
  assert.doesNotMatch(busyDoctor.diagnosis?.next_action ?? '', /Stop the stale host process/i);
  await busyHost.close();

  // 2. R1-10: doctor() returns specific next_action for access_denied and direct + direct_unreachable.
  const accessDeniedDoctor = await antigravityProvider.doctor(
    { signal: undefined },
    {
      stateDir: fixture.stateDir,
      env: {},
      antigravity: {
        probe: async () => ({
          configured: true,
          reachable: false,
          mode: 'direct',
          hostState: 'direct_unreachable',
          binaryAvailable: true,
          detail: 'Antigravity Language Server denied access (HTTP 401).',
          reason: 'access_denied',
        }),
      },
    },
    { who: { kind: 'antigravity', conversationId: 'ag-auth-1' } },
  );
  assert.equal(accessDeniedDoctor.diagnosis?.reason, 'access_denied');
  assert.match(accessDeniedDoctor.diagnosis?.next_action ?? '', /NODE_DEBUG/);
  assert.match(accessDeniedDoctor.diagnosis?.next_action ?? '', /CSRF/i);

  const directUnreachableDoctor = await antigravityProvider.doctor(
    { signal: undefined },
    {
      stateDir: fixture.stateDir,
      env: {},
      antigravity: {
        probe: async () => ({
          configured: true,
          reachable: false,
          mode: 'direct',
          hostState: 'direct_unreachable',
          binaryAvailable: true,
          detail: 'Antigravity Language Server is not reachable (ECONNREFUSED).',
          reason: 'route_unavailable',
        }),
      },
    },
    { who: { kind: 'antigravity', conversationId: 'ag-direct-1' } },
  );
  assert.equal(directUnreachableDoctor.diagnosis?.reason, 'route_unavailable');
  assert.match(directUnreachableDoctor.diagnosis?.next_action ?? '', /ANTIGRAVITY_LS_ADDRESS/);
  assert.doesNotMatch(directUnreachableDoctor.diagnosis?.next_action ?? '', /^Start the Antigravity bridge host/);

  // 3. R1-9: withStateLockAsync emits lock_busy diagnostics to stateDir even WITHOUT an outer ALS diag context!
  const lockDiagDir = path.join(fixture.root, 'lock-diag-no-als');
  fs.mkdirSync(lockDiagDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(lockDiagDir, 'state.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'hold-no-als', createdAt: Date.now() }));
  t.after(() => { try { fs.unlinkSync(lockFile); } catch {} });

  const healthyLs = await mockLsServer(t, { csrfToken, conversations: new Map() });
  const prevStateEnv = process.env.MULTI_AGENT_BRIDGE_STATE_DIR;
  delete process.env.MULTI_AGENT_BRIDGE_STATE_DIR;
  try {
    await assert.rejects(
      startAntigravityHostServer({
        stateDir: lockDiagDir,
        lsAddress: healthyLs.lsAddress,
        csrfToken,
        env: {},
      }),
      err => err.reason === 'state_busy',
    );
  } finally {
    if (prevStateEnv !== undefined) process.env.MULTI_AGENT_BRIDGE_STATE_DIR = prevStateEnv;
  }
  const lockDiagEvents = readDiagnosticEvents({ stateDir: lockDiagDir, limit: 50 });
  assert.ok(
    lockDiagEvents.some(ev => ev.comp === 'store' && ev.phase === 'lock' && ev.detail === 'lock_busy' && ev.reason === 'state_busy'),
    `expected lock_busy diagnostic written to stateDir without ALS context; saw ${JSON.stringify(lockDiagEvents)}`,
  );

  // 4. R1-7: Startup state_busy retry loop aborts immediately on --exit-on-stdin-close (and SIGINT) and returns 0 with 0 host file!
  const abortStdin = new PassThrough();
  const abortStderr = new PassThrough();
  let abortErrText = '';
  abortStderr.setEncoding('utf8').on('data', chunk => { abortErrText += chunk; });
  const startedAt = Date.now();
  const abortPromise = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: lockDiagDir,
      ANTIGRAVITY_LS_ADDRESS: healthyLs.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: ['--exit-on-stdin-close'],
    stdin: abortStdin,
    stderr: abortStderr,
    livenessIntervalMs: 5_000,
  });
  await delay(120);
  abortStdin.end();
  const abortCode = await abortPromise;
  const abortElapsed = Date.now() - startedAt;
  assert.equal(abortCode, 0, `aborted startup must return 0 cleanly; stderr=${abortErrText}`);
  assert.equal(abortErrText, '', 'aborted startup must not log start_failed error text');
  assert.ok(abortElapsed < 3_000, `startup abort must cancel promptly instead of waiting 5s lock timeout (took ${abortElapsed}ms)`);
  assert.equal(fs.existsSync(path.join(lockDiagDir, 'antigravity-host.json')), false);

  // Also test SIGINT and SIGTERM aborts during startup lock contention.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const sigStartedAt = Date.now();
    const sigStderr = new PassThrough();
    const sigPromise = runAntigravityHostSidecar({
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: lockDiagDir,
        ANTIGRAVITY_LS_ADDRESS: healthyLs.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      argv: [],
      stdin: new PassThrough(),
      stderr: sigStderr,
      livenessIntervalMs: 5_000,
    });
    await delay(120);
    process.emit(sig);
    const sigCode = await sigPromise;
    const sigElapsed = Date.now() - sigStartedAt;
    assert.equal(sigCode, 0, `${sig} during startup retry must exit 0`);
    assert.ok(sigElapsed < 3_000, `${sig} during startup retry must cancel promptly (took ${sigElapsed}ms)`);
    assert.equal(fs.existsSync(path.join(lockDiagDir, 'antigravity-host.json')), false);
  }
});

test('R2-1/R2-2/R2-3/R2-8/R2-9: sidecar --exit-on-stdin-close open-pipe exit, host /get isSubagent, preferredHost error priority, NODE_DEBUG facts-only & protocol_incompatible, and rounded host budget_ms', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const sidecarScriptPath = fileURLToPath(new URL('../scripts/antigravity-host.mjs', import.meta.url));
  const repairVerbRe = /\b(?:disable|unset|retry|restart|relaunch|open|run|install|start|stop|enable|check)\b/i;

  // 1. R2-1: Real child process with --exit-on-stdin-close exits cleanly while parent keeps piped stdin OPEN!
  const csrfR2 = `csrf-r2-1-${crypto.randomUUID()}`;
  const lsR2 = await mockLsServer(t, {
    csrfToken: csrfR2,
    conversations: new Map([
      ['conv-r2-root', { id: 'conv-r2-root', annotations: { title: 'Root' }, state: { runState: 'RUN_STATE_IDLE' } }],
      ['conv-r2-sub', { id: 'conv-r2-sub', metadata: { parentConversationId: 'conv-r2-root' }, annotations: { title: 'Sub' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const liveHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: lsR2.lsAddress,
    csrfToken: csrfR2,
    env: {},
  });
  t.after(() => liveHost.close());

  const spawnWithOpenStdin = env => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [sidecarScriptPath, '--exit-on-stdin-close'], {
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // Keep cold process startup and the host deduplication probe separate
    // from the exit deadline. The terminal diagnostic precedes stdin cleanup.
    let alreadyRunning = false;
    let reported = false;
    let diagnostic = '';
    child.stdout.resume();
    const timedOut = () => {
      try { child.kill(); } catch {}
      reject(new Error(reported ? 'sidecar hung with open stdin' : 'sidecar did not finish startup'));
    };
    let timer = setTimeout(timedOut, 30_000);
    child.stderr.setEncoding('utf8').on('data', chunk => {
      diagnostic = (diagnostic + chunk).slice(-1024);
      alreadyRunning ||= /already running/i.test(diagnostic);
      if (!reported && (alreadyRunning || /failed to start/i.test(diagnostic))) {
        reported = true;
        clearTimeout(timer);
        timer = setTimeout(timedOut, 6_000);
      }
    });
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ code, signal, alreadyRunning });
    });
    // Intentionally DO NOT call child.stdin.end()!
  });

  // 1a. dedup_existing with open piped stdin exits 0 promptly.
  const dedupChild = await spawnWithOpenStdin({
    MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
    ANTIGRAVITY_LS_ADDRESS: lsR2.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: csrfR2,
  });
  assert.equal(dedupChild.code, 0, 'dedup_existing child must exit 0 with open stdin');
  assert.equal(dedupChild.alreadyRunning, true);

  // 1b. Startup error (non-loopback address) with open piped stdin exits 1 promptly.
  const badStartChild = await spawnWithOpenStdin({
    MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
    ANTIGRAVITY_LS_ADDRESS: 'evil.example.com:8080',
    ANTIGRAVITY_CSRF_TOKEN: csrfR2,
  });
  assert.equal(badStartChild.code, 1, 'startup error child must exit 1 with open stdin');

  // 1c. Unit spy confirms stdin.pause() and stdin.unref() are called in finally on dedup_existing, SIGTERM, and ls_unreachable.
  const makeSpyStdin = () => {
    const stream = new PassThrough();
    let paused = 0;
    let unrefed = 0;
    const origPause = stream.pause.bind(stream);
    stream.pause = () => { paused++; return origPause(); };
    stream.unref = () => { unrefed++; return stream; };
    return { stream, get paused() { return paused; }, get unrefed() { return unrefed; } };
  };
  const dedupSpy = makeSpyStdin();
  assert.equal(
    await runAntigravityHostSidecar({
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        ANTIGRAVITY_LS_ADDRESS: lsR2.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfR2,
      },
      argv: ['--exit-on-stdin-close'],
      stdin: dedupSpy.stream,
      stderr: new PassThrough(),
      livenessIntervalMs: 0,
    }),
    0,
  );
  assert.ok(dedupSpy.paused >= 1 && dedupSpy.unrefed >= 1, 'dedup_existing must pause and unref stdin');

  // Also confirm ls_unreachable and SIGTERM pause and unref stdin when --exit-on-stdin-close is set!
  const unreachDir = path.join(fixture.root, 'r2-1-unreach');
  fs.mkdirSync(unreachDir, { recursive: true, mode: 0o700 });
  const deadLsServer = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'unauthenticated' }));
  });
  await new Promise(resolve => deadLsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => deadLsServer.close(resolve)));
  const deadLsAddr = `127.0.0.1:${deadLsServer.address().port}`;
  const unreachSpy = makeSpyStdin();
  assert.equal(
    await runAntigravityHostSidecar({
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: unreachDir,
        ANTIGRAVITY_LS_ADDRESS: deadLsAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'tok-unreach-r2',
      },
      argv: ['--exit-on-stdin-close'],
      stdin: unreachSpy.stream,
      stderr: new PassThrough(),
      livenessIntervalMs: 30,
      livenessTimeoutMs: 500,
      livenessFailureLimit: 2,
    }),
    0,
  );
  assert.ok(unreachSpy.paused >= 1 && unreachSpy.unrefed >= 1, 'ls_unreachable must pause and unref stdin');

  const sigtermDir = path.join(fixture.root, 'r2-1-sigterm');
  fs.mkdirSync(sigtermDir, { recursive: true, mode: 0o700 });
  const sigtermSpy = makeSpyStdin();
  const sigtermDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: sigtermDir,
      ANTIGRAVITY_LS_ADDRESS: lsR2.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfR2,
    },
    argv: ['--exit-on-stdin-close'],
    stdin: sigtermSpy.stream,
    stderr: new PassThrough(),
    livenessIntervalMs: 0,
  });
  const sigtermHostFile = path.join(sigtermDir, 'antigravity-host.json');
  const waitSig = Date.now() + 5_000;
  while (!fs.existsSync(sigtermHostFile) && Date.now() < waitSig) await delay(20);
  assert.equal(fs.existsSync(sigtermHostFile), true);
  process.emit('SIGTERM');
  assert.equal(await sigtermDone, 0);
  assert.ok(sigtermSpy.paused >= 1 && sigtermSpy.unrefed >= 1, 'SIGTERM must pause and unref stdin');

  // 2. R2-2: host.mjs:/get preserves isSubagent: true for subagents and omits it for roots!
  const subRecord = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-r2-sub' });
  assert.equal(subRecord.isSubagent, true);
  const rootRecord = await getAntigravityConversation({ stateDir: fixture.stateDir, env: {}, conversationId: 'conv-r2-root' });
  assert.equal('isSubagent' in rootRecord, false);

  // 3. R2-9: requestAntigravityHost rounds fractional remainingMs(signal) to integer budget_ms in host_request span!
  const hostCall = startCall({ deadlineMs: 4_321.4 });
  t.after(() => hostCall.dispose());
  await delay(15);
  await runWithDiagContext({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'list_conversations',
    app: 'antigravity',
  }, () => listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 5, signal: hostCall.signal }));
  const hostReqSpans = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 })
    .filter(ev => ev.phase === 'host_request' && ev.transport === 'host');
  assert.ok(hostReqSpans.length >= 1, 'expected host_request diagnostic span');
  assert.ok(
    hostReqSpans.every(ev => Number.isSafeInteger(ev.budget_ms) && ev.budget_ms > 0),
    `host_request budget_ms must survive sanitizeEvent as positive int: ${JSON.stringify(hostReqSpans)}`,
  );

  // 4. R2-3: Multi-surface sendToAntigravity preserves preferredHost route_unavailable over other surface 404 (host-proxy AND direct-env)!
  const multiDir = path.join(fixture.root, 'multi-surface-r2-3');
  fs.mkdirSync(multiDir, { recursive: true, mode: 0o700 });
  const lsA = await mockLsServer(t, {
    csrfToken: 'tok-r2-a',
    conversations: new Map([
      ['conv-only-a', { id: 'conv-only-a', annotations: { title: 'Only A' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const lsB = await mockLsServer(t, {
    csrfToken: 'tok-r2-b',
    conversations: new Map([
      ['conv-only-b', { id: 'conv-only-b', annotations: { title: 'Only B' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const lsC = await mockLsServer(t, {
    csrfToken: 'tok-r2-c',
    conversations: new Map([
      ['conv-only-c', { id: 'conv-only-c', annotations: { title: 'Only C' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const hostA = await startAntigravityHostServer({ stateDir: multiDir, lsAddress: lsA.lsAddress, csrfToken: 'tok-r2-a', env: {} });
  t.after(() => hostA.close());
  const hostB = await startAntigravityHostServer({ stateDir: multiDir, lsAddress: lsB.lsAddress, csrfToken: 'tok-r2-b', env: {} });
  t.after(() => hostB.close());

  const resolvedA = await resolveAntigravityTarget({ stateDir: multiDir, env: {}, conversationId: 'conv-only-a' });
  assert.equal(resolvedA.host?.generation, hostA.generation);
  // Kill hostA pre-write while hostB (other surface returning 404) stays live.
  await hostA.close();

  // 4a. Host-proxy mode (no direct env): hostB returns 404 -> must throw failedPreferredError (route_unavailable), NOT target_unavailable!
  await assert.rejects(
    sendToAntigravity({
      stateDir: multiDir,
      env: {},
      conversationId: 'conv-only-a',
      text: 'msg after hostA died',
      preferredHost: resolvedA.host,
    }),
    err => err.reason === 'route_unavailable' && err.unreachableHost === true && err.deliveryUnknown !== true,
    'host-proxy failover must surface preferredHost route_unavailable over unrelated hostB 404',
  );

  // 4b. Direct-env mode (direct LS is Surface B returning 404, hostB matches direct lsKey so otherGroups is empty):
  //     must throw failedPreferredError (route_unavailable), NOT directError (target_unavailable)!
  const directEnvB = { ANTIGRAVITY_LS_ADDRESS: lsB.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'tok-r2-b' };
  await assert.rejects(
    sendToAntigravity({
      stateDir: multiDir,
      env: directEnvB,
      conversationId: 'conv-only-a',
      text: 'msg after hostA died (direct env, empty otherGroups)',
      preferredHost: resolvedA.host,
    }),
    err => err.reason === 'route_unavailable' && err.unreachableHost === true && err.deliveryUnknown !== true,
    'direct-env failover with empty otherGroups must surface preferredHost route_unavailable over direct 404',
  );

  // 4c. Direct-env mode with another live surface hostC returning 404:
  //     must STILL throw failedPreferredError (route_unavailable), NOT target_unavailable!
  const hostC = await startAntigravityHostServer({ stateDir: multiDir, lsAddress: lsC.lsAddress, csrfToken: 'tok-r2-c', env: {} });
  t.after(() => hostC.close());
  await assert.rejects(
    sendToAntigravity({
      stateDir: multiDir,
      env: directEnvB,
      conversationId: 'conv-only-a',
      text: 'msg after hostA died (direct env + hostC 404)',
      preferredHost: resolvedA.host,
    }),
    err => err.reason === 'route_unavailable' && err.unreachableHost === true && err.deliveryUnknown !== true,
    'direct-env failover with unrelated hostC 404 must surface preferredHost route_unavailable',
  );

  // 5. R2-8a: Unsafe NODE_DEBUG emits facts-only check.detail (zero repair verbs) in BOTH direct and host modes!
  const prevNodeDebug = process.env.NODE_DEBUG;
  try {
    process.env.NODE_DEBUG = 'http';
    const directDebugProbe = await probeAntigravityHost({
      stateDir: fixture.stateDir,
      env: { ANTIGRAVITY_LS_ADDRESS: lsR2.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfR2 },
    });
    assert.equal(directDebugProbe.reachable, false);
    assert.equal(directDebugProbe.reason, 'access_denied');
    assert.doesNotMatch(directDebugProbe.detail, repairVerbRe, `direct NODE_DEBUG probe.detail must be facts-only: ${directDebugProbe.detail}`);

    const directDebugDoc = await antigravityProvider.doctor(
      { signal: undefined },
      { stateDir: fixture.stateDir, env: { ANTIGRAVITY_LS_ADDRESS: lsR2.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfR2 } },
      { who: { kind: 'antigravity', conversationId: 'conv-r2-root' } },
    );
    const directDebugCheck = directDebugDoc.checks.find(c => c.name === 'antigravity_host');
    assert.equal(directDebugCheck?.reason, 'access_denied');
    assert.doesNotMatch(directDebugCheck?.detail ?? '', repairVerbRe, `direct NODE_DEBUG check.detail must be facts-only: ${directDebugCheck?.detail}`);
    assert.match(directDebugDoc.diagnosis?.next_action ?? '', /Unset NODE_DEBUG/i);

    const hostDebugProbe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
    assert.equal(hostDebugProbe.reachable, false);
    assert.equal(hostDebugProbe.reason, 'access_denied');
    assert.doesNotMatch(hostDebugProbe.detail, repairVerbRe, `host NODE_DEBUG probe.detail must be facts-only: ${hostDebugProbe.detail}`);

    const hostDebugDoc = await antigravityProvider.doctor(
      { signal: undefined },
      { stateDir: fixture.stateDir, env: {} },
      { who: { kind: 'antigravity', conversationId: 'conv-r2-root' } },
    );
    const hostDebugCheck = hostDebugDoc.checks.find(c => c.name === 'antigravity_host');
    assert.equal(hostDebugCheck?.reason, 'access_denied');
    assert.doesNotMatch(hostDebugCheck?.detail ?? '', repairVerbRe, `host NODE_DEBUG check.detail must be facts-only: ${hostDebugCheck?.detail}`);
    assert.match(hostDebugDoc.diagnosis?.next_action ?? '', /Unset NODE_DEBUG/i);
  } finally {
    if (prevNodeDebug === undefined) delete process.env.NODE_DEBUG;
    else process.env.NODE_DEBUG = prevNodeDebug;
  }

  // 6. R2-8b: fallbackHealth.lsReason === 'protocol_incompatible' propagates to probeAntigravityHost and doctor()!
  const protoDir = path.join(fixture.root, 'proto-incompat-r2-8');
  fs.mkdirSync(protoDir, { recursive: true, mode: 0o700 });
  const badProtoSockets = new Set();
  const badProtoServer = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html>Not Found</html>');
  });
  badProtoServer.on('connection', socket => {
    badProtoSockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => badProtoSockets.delete(socket));
  });
  await new Promise(resolve => badProtoServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of badProtoSockets) socket.destroy();
    if (badProtoServer.listening) await new Promise(resolve => badProtoServer.close(resolve));
  });
  const badProtoAddr = `127.0.0.1:${badProtoServer.address().port}`;
  const protoHost = await startAntigravityHostServer({
    stateDir: protoDir,
    lsAddress: badProtoAddr,
    csrfToken: 'tok-proto-r2',
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => protoHost.close());

  const protoProbe = await probeAntigravityHost({ stateDir: protoDir, env: {} });
  assert.equal(protoProbe.reachable, false);
  assert.equal(protoProbe.hostState, 'protocol_incompatible');
  assert.equal(protoProbe.hostAlive, true);
  assert.equal(protoProbe.reason, 'protocol_incompatible');
  assert.doesNotMatch(protoProbe.detail, repairVerbRe, `protocol_incompatible detail must be facts-only: ${protoProbe.detail}`);

  const protoDoc = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: protoDir, env: {} },
    { who: { kind: 'antigravity', conversationId: 'conv-r2-root' } },
  );
  const protoCheck = protoDoc.checks.find(c => c.name === 'antigravity_host');
  assert.equal(protoCheck?.status, 'fail');
  assert.equal(protoCheck?.reason, 'protocol_incompatible');
  assert.doesNotMatch(protoCheck?.detail ?? '', repairVerbRe);
  assert.equal(protoDoc.diagnosis?.reason, 'protocol_incompatible');
  assert.match(protoDoc.diagnosis?.next_action ?? '', /incompatible protocol response/i);
  assert.doesNotMatch(protoDoc.diagnosis?.next_action ?? '', /CSRF token is stale/i);

  // Direct mode protocol_incompatible also gets the matching doctor branch!
  const directProtoProbe = await probeAntigravityHost({
    stateDir: protoDir,
    env: { ANTIGRAVITY_LS_ADDRESS: badProtoAddr, ANTIGRAVITY_CSRF_TOKEN: 'tok-proto-r2' },
  });
  assert.equal(directProtoProbe.hostState, 'protocol_incompatible');
  assert.equal(directProtoProbe.reason, 'protocol_incompatible');
  const directProtoDoc = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: protoDir, env: { ANTIGRAVITY_LS_ADDRESS: badProtoAddr, ANTIGRAVITY_CSRF_TOKEN: 'tok-proto-r2' } },
    { who: { kind: 'antigravity', conversationId: 'conv-r2-root' } },
  );
  assert.equal(directProtoDoc.diagnosis?.reason, 'protocol_incompatible');
  assert.match(directProtoDoc.diagnosis?.next_action ?? '', /ANTIGRAVITY_LS_ADDRESS/i);
});

test('Antigravity sidecar startup keeps raw filesystem errors out of stderr', async t => {
  const { stateDir } = await nativeFixture(t);
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const original = fs.lstatSync;
  const marker = 'private-registry-detail';
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (path.basename(String(file)) === 'antigravity-host.json') {
      throw Object.assign(new Error(marker), { code: 'EIO' });
    }
    return original(file, options);
  });
  const stderr = new PassThrough();
  const code = await runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: stateDir,
      MULTI_AGENT_BRIDGE_LOG: 'off',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:23456',
      ANTIGRAVITY_CSRF_TOKEN: 'test',
    },
    stderr, argv: [],
  });
  assert.equal(code, 1);
  const text = stderr.read().toString();
  assert.match(text, /failed to start/i);
  assert.equal(text.includes(marker), false);
});

test('Antigravity mixed-version hosts require explicit caller roles even at the same version', async t => {
  const { stateDir } = await nativeFixture(t);
  const csrfToken = 'test';
  const { lsAddress } = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      ['child', { conversationId: 'child', parentConversationId: 'main' }],
      ['main', { conversationId: 'main' }],
    ]),
  });
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version.split('+')[0];
  const options = { stateDir, lsAddress, csrfToken };
  let legacyLookups = 0;
  await registerTestHost(t, {
    ...options,
    respond(req, res) {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        if (req.url === '/health') return res.end(JSON.stringify({ ok: true, lsReachable: true, version }));
        legacyLookups++;
        const { conversationId } = JSON.parse(raw);
        res.end(JSON.stringify({ ok: true, result: { conversation_id: conversationId, archived: false } }));
      });
    },
  });
  const check = (conversationId, verify) => resolveAntigravityCaller({
    stateDir, env: {}, metadata: { 'antigravity.google/conversation_id': conversationId },
    toolName: verify ? 'send' : 'list_deliveries', args: {}, verify,
  });
  for (const verify of [false, true]) {
    await assert.rejects(check('child', verify), err => err.reason === 'caller_unverified' && err.unidentified === undefined);
  }
  assert.equal(await findLiveAntigravityHostForLs(options), null);
  const registry = path.join(stateDir, 'antigravity-host.json');
  const legacy = JSON.parse(fs.readFileSync(registry));
  fs.writeFileSync(registry, JSON.stringify({ ...legacy, publishedAt: Date.now() + 60_000 }));
  const host = await startAntigravityHostServer({ ...options, env: {} });
  t.after(() => host.close());
  legacyLookups = 0;
  assert.equal((await findLiveAntigravityHostForLs(options)).generation, host.generation);
  for (const verify of [false, true]) {
    await assert.rejects(check('child', verify), { reason: 'access_denied', subagent: true });
    assert.equal((await check('main', verify)).conversationId, 'main');
  }
  assert.equal(legacyLookups, 0);
});

test('Antigravity host cannot confirm /send before accepting the body', async t => {
  const { stateDir } = await nativeFixture(t);
  let received = 0;
  await registerTestHost(t, {
    stateDir, lsAddress: '127.0.0.1:12345', csrfToken: 'test',
    respond(req, res) {
      assert.equal(req.headers.expect, '100-continue');
      req.on('data', chunk => { received += chunk.length; });
      res.end(JSON.stringify({ ok: true, result: { status: 'submitted', recipientId: 'target' } }));
    },
  });
  await assert.rejects(sendToAntigravity({ stateDir, env: {}, conversationId: 'target', text: 'a'.repeat(20_000) }),
    { reason: 'protocol_incompatible', deliveryUnknown: false });
  assert.equal(received, 0);
});

test('Antigravity host rejects ambiguous or mismatched confirmations after a write', async t => {
  let payload;
  t.mock.method(https, 'request', (_options, onResponse) => {
    const request = new PassThrough();
    request.once('finish', () => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.end(JSON.stringify(payload));
    });
    queueMicrotask(() => {
      const socket = new PassThrough();
      request.emit('socket', socket);
      socket.emit('secureConnect');
    });
    return request;
  });
  const preferredHost = { pid: process.pid, generation: crypto.randomUUID(), token: '0'.repeat(32), port: 1 };
  for (payload of [{}, { ok: true }, { ok: true, result: { status: 'submitted', recipientId: 'other' } }]) {
    await assert.rejects(sendToAntigravity({ preferredHost, conversationId: 'target', text: 'once', env: {} }),
      error => error.reason === 'delivery_unconfirmed' && error.deliveryUnknown === true);
  }
});

test('R3-2/R3-4: probeAntigravityHost propagates /health lsReason access_denied with host-mode doctor guidance, and sidecar handles Windows case-insensitive env keys', async t => {
  const fixture = await nativeFixture(t);
  const repairVerbRe = /\b(?:unset|disable|restart|relaunch|stop|start|install|update|check|retry|run|enable)\b/i;

  // 1. R3-2: Live host whose LS denies access (HTTP 401) -> probeAntigravityHost returns access_denied (not route_unavailable!)
  //    and antigravityProvider.doctor() branches host vs direct next_action.
  const lsAuth = await mockLsServer(t, { csrfToken: 'expected-csrf-r3-2', conversations: new Map() });
  const authDir = path.join(fixture.root, 'auth-denied-r3-2');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const authHost = await startAntigravityHostServer({
    stateDir: authDir,
    lsAddress: lsAuth.lsAddress,
    csrfToken: 'stale-wrong-csrf-r3-2',
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => authHost.close());

  const hostDeniedProbe = await probeAntigravityHost({ stateDir: authDir, env: {} });
  assert.equal(hostDeniedProbe.configured, true);
  assert.equal(hostDeniedProbe.reachable, false);
  assert.equal(hostDeniedProbe.mode, 'host');
  assert.equal(hostDeniedProbe.hostState, 'access_denied');
  assert.equal(hostDeniedProbe.hostAlive, true);
  assert.equal(hostDeniedProbe.binaryAvailable, true);
  assert.equal(hostDeniedProbe.reason, 'access_denied');
  assert.equal(hostDeniedProbe.detail, 'A registered Antigravity host is alive, but its Language Server denied access.');
  assert.doesNotMatch(hostDeniedProbe.detail, repairVerbRe, 'host access_denied detail must be facts-only');

  const hostDeniedDoc = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: authDir, env: {} },
    { who: { kind: 'antigravity', conversationId: 'conv-r3-2' } },
  );
  const hostDeniedCheck = hostDeniedDoc.checks.find(c => c.name === 'antigravity_host');
  assert.equal(hostDeniedCheck?.status, 'fail');
  assert.equal(hostDeniedCheck?.reason, 'access_denied');
  assert.doesNotMatch(hostDeniedCheck?.detail ?? '', repairVerbRe);
  assert.equal(hostDeniedDoc.diagnosis?.reason, 'access_denied');
  assert.match(hostDeniedDoc.diagnosis?.next_action ?? '', /Unset NODE_DEBUG and NODE_DEBUG_NATIVE/i);
  assert.match(hostDeniedDoc.diagnosis?.next_action ?? '', /antigravity-host\.mjs/i);
  assert.match(hostDeniedDoc.diagnosis?.next_action ?? '', /restart Antigravity App/i);

  // Direct mode access_denied keeps direct-env next_action (without instructing to stop a host process).
  const directDeniedProbe = await probeAntigravityHost({
    stateDir: authDir,
    env: { ANTIGRAVITY_LS_ADDRESS: lsAuth.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'wrong-direct-csrf' },
  });
  assert.equal(directDeniedProbe.mode, 'direct');
  assert.equal(directDeniedProbe.hostState, 'access_denied');
  assert.equal(directDeniedProbe.reason, 'access_denied');
  const directDeniedDoc = await antigravityProvider.doctor(
    { signal: undefined },
    { stateDir: authDir, env: { ANTIGRAVITY_LS_ADDRESS: lsAuth.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'wrong-direct-csrf' } },
    { who: { kind: 'antigravity', conversationId: 'conv-r3-2' } },
  );
  assert.equal(directDeniedDoc.diagnosis?.reason, 'access_denied');
  assert.match(directDeniedDoc.diagnosis?.next_action ?? '', /Unset NODE_DEBUG and NODE_DEBUG_NATIVE/i);
  assert.match(directDeniedDoc.diagnosis?.next_action ?? '', /ANTIGRAVITY_CSRF_TOKEN/i);
  assert.doesNotMatch(directDeniedDoc.diagnosis?.next_action ?? '', /stop the stale host process/i);

  // 2. R3-4: runAntigravityHostSidecar honors Windows last-key case-insensitive env lookup for LS vars and PINNED_SIDECAR_KEYS!
  const winLsToken = 'csrf-win-case-r3-4';
  const winLs = await mockLsServer(t, { csrfToken: winLsToken, conversations: new Map() });
  const userStateDir = path.join(fixture.root, 'win-user-state');
  const pinnedStateDir = path.join(fixture.root, 'win-pinned-state');
  fs.mkdirSync(userStateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pinnedStateDir, { recursive: true, mode: 0o700 });
  const stagedConfigPath = path.join(fixture.root, 'mcp-source-r3-4.json');
  fs.writeFileSync(stagedConfigPath, JSON.stringify({
    mcpServers: {
      'multi-agent-bridge': {
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir,
          MULTI_AGENT_BRIDGE_LOG: 'error',
        },
      },
    },
  }));

  const winStdin = new PassThrough();
  const winStderr = new PassThrough();
  const winSidecarDone = runAntigravityHostSidecar({
    platform: 'win32',
    configUrl: stagedConfigPath,
    argv: ['--exit-on-stdin-close'],
    stdin: winStdin,
    stderr: winStderr,
    livenessIntervalMs: 0,
    env: {
      // Earlier stale values shadowed by later different-case overrides (last-key wins on Windows).
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      antigravity_ls_address: winLs.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'wrong-earlier-token',
      AntiGravity_Csrf_Token: winLsToken,
      // Lowercase user override MUST beat pinned MULTI_AGENT_BRIDGE_STATE_DIR and MULTI_AGENT_BRIDGE_LOG!
      multi_agent_bridge_state_dir: userStateDir,
      multi_agent_bridge_log: 'info',
    },
  });

  const waitUntil = Date.now() + 5_000;
  let registered = [];
  while (Date.now() < waitUntil) {
    registered = await getAntigravityHosts({ stateDir: userStateDir });
    if (registered.length > 0) break;
    await delay(25);
  }
  assert.equal(registered.length, 1, 'sidecar must register in lowercase multi_agent_bridge_state_dir override');
  assert.equal((await getAntigravityHosts({ stateDir: pinnedStateDir })).length, 0, 'pinned stateDir must not override lowercase env');
  const userProbe = await probeAntigravityHost({ stateDir: userStateDir, env: {} });
  assert.equal(userProbe.reachable, true, 'sidecar must authenticate using last-key case-variant LS address & CSRF token');

  winStdin.end();
  assert.equal(await winSidecarDone, 0);
  const sidecarEvents = readDiagnosticEvents({ stateDir: userStateDir, limit: 20 });
  assert.ok(
    sidecarEvents.some(ev => ev.comp === 'ag_host' && ev.op === 'host_start' && ev.detail === 'started'),
    'lowercase multi_agent_bridge_log=info override must beat pinned error level and write host_start event',
  );

  // When a case-variant key is explicitly empty (''), pinned fallback still applies under the canonical key.
  const emptyVarStdin = new PassThrough();
  const emptyVarStderr = new PassThrough();
  const emptyVarDone = runAntigravityHostSidecar({
    platform: 'win32',
    configUrl: stagedConfigPath,
    argv: ['--exit-on-stdin-close'],
    stdin: emptyVarStdin,
    stderr: emptyVarStderr,
    livenessIntervalMs: 0,
    env: {
      antigravity_ls_address: winLs.lsAddress,
      antigravity_csrf_token: winLsToken,
      multi_agent_bridge_state_dir: '',
    },
  });
  const waitPinnedUntil = Date.now() + 5_000;
  let pinnedHosts = [];
  while (Date.now() < waitPinnedUntil) {
    pinnedHosts = await getAntigravityHosts({ stateDir: pinnedStateDir });
    if (pinnedHosts.length > 0) break;
    await delay(25);
  }
  assert.equal(pinnedHosts.length, 1, 'empty lowercase stateDir falls back to pinned MULTI_AGENT_BRIDGE_STATE_DIR');
  emptyVarStdin.end();
  assert.equal(await emptyVarDone, 0);
});

test('R4-2: scripts/antigravity-host.mjs calls stopProcessProbe() on main-module exit so a booting WindowsProcessHelper never hangs shutdown', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-r4-2-${crypto.randomUUID()}`;
  const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
  const sidecarScriptPath = fileURLToPath(new URL('../scripts/antigravity-host.mjs', import.meta.url));
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const helperLogPath = path.join(fixture.root, 'helper-probe.log');
  const sleepHelperPath = path.join(fixture.root, 'slow-ps-helper.mjs');
  const preloadPath = path.join(fixture.root, 'preload-slow-helper.mjs');

  // Fake WindowsProcessHelper child that stays alive & ref'd without emitting 'R' (simulates a 10s cold PowerShell boot).
  fs.writeFileSync(sleepHelperPath, 'const timer = setTimeout(() => {}, 30_000);\nprocess.stdin.resume();\n');
  fs.writeFileSync(preloadPath, `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const logPath = process.env.R4_HELPER_LOG;
const sleepHelperPath = process.env.R4_SLEEP_HELPER;
const origSpawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args?.at(-1)?.includes("WriteLine('R')")) {
    fs.appendFileSync(logPath, 'spawn\\n');
    const child = origSpawn(process.execPath, [sleepHelperPath], options);
    const origKill = child.kill.bind(child);
    child.kill = (...kargs) => {
      fs.appendFileSync(logPath, 'kill\\n');
      return origKill(...kargs);
    };
    return child;
  }
  return origSpawn(command, args, options);
};
syncBuiltinESMExports();
`);

  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(preloadPath).href, sidecarScriptPath, '--exit-on-stdin-close'],
    {
      env: {
        ...process.env,
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
        R4_HELPER_LOG: helperLogPath,
        R4_SLEEP_HELPER: sleepHelperPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let childStderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { childStderr += chunk; });
  child.stdout.resume();
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  // Wait until the sidecar publishes antigravity-host.json (while our slow fake helper is still booting & ref'd on Windows).
  const pubDeadline = Date.now() + 15_000;
  while (!fs.existsSync(hostFile) && child.exitCode === null && Date.now() < pubDeadline) await delay(25);
  assert.equal(fs.existsSync(hostFile), true, `sidecar should publish host file; stderr=${childStderr}`);

  // Close stdin and verify the sidecar tears down and exits promptly without hanging on the 10s helper startup window!
  const shutdownStartedAt = Date.now();
  child.stdin.end();
  const [exitCode, exitSignal] = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`sidecar hung on exit after stdin EOF; stderr=${childStderr}`));
    }, 6_000);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]); });
    child.once('error', err => { clearTimeout(timer); reject(err); });
  });
  const shutdownElapsedMs = Date.now() - shutdownStartedAt;

  assert.equal(exitSignal, null);
  assert.equal(exitCode, 0, `sidecar must exit 0 cleanly; stderr=${childStderr}`);
  assert.equal(fs.existsSync(hostFile), false, 'sidecar must remove antigravity-host.json on exit');
  assert.ok(shutdownElapsedMs < 4_500, `sidecar must exit promptly instead of waiting 10s on WindowsProcessHelper (took ${shutdownElapsedMs}ms)`);

  if (process.platform === 'win32') {
    const events = fs.existsSync(helperLogPath)
      ? fs.readFileSync(helperLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      : [];
    assert.ok(events.includes('spawn'), `expected WindowsProcessHelper spawn during state lock; saw ${JSON.stringify(events)}`);
    assert.ok(events.includes('kill'), `expected stopProcessProbe() to kill booting WindowsProcessHelper on exit; saw ${JSON.stringify(events)}`);

    // Also verify in-process runAntigravityHostSidecar() does NOT call stopProcessProbe() and disrupt concurrent probes.
    t.after(() => stopProcessProbe());
    const probePromise = readProcessStart(process.pid);
    const fastExit = await runAntigravityHostSidecar({ env: {}, stderr: new PassThrough(), argv: [] });
    assert.equal(fastExit, 1);
    const probeResult = await probePromise;
    assert.match(probeResult.start ?? '', /^[0-9]+$/, 'in-process runAntigravityHostSidecar must not abort concurrent process probes');
  }
});

test('R4-4: coalescedList aborts in-flight warmupController before starting a foreground list', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-r4-4-${crypto.randomUUID()}`;
  let listCount = 0;
  let warmupAborted = false;
  let notifyWarmupStarted;
  const warmupStarted = new Promise(resolve => { notifyWarmupStarted = resolve; });
  let notifyWarmupAborted;
  const warmupAbortedPromise = new Promise(resolve => { notifyWarmupAborted = resolve; });
  const heldResponses = new Set();

  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        listCount++;
        if (listCount === 1) {
          // Hold the initial warmup ListConversations open indefinitely until aborted by incoming /list.
          heldResponses.add(res);
          const onClose = () => {
            heldResponses.delete(res);
            if (!res.writableEnded) {
              warmupAborted = true;
              notifyWarmupAborted?.();
            }
          };
          req.once('close', onClose);
          res.once('close', onClose);
          notifyWarmupStarted?.();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversations: [{
            conversationId: 'conv-fg-after-warmup',
            annotations: { title: 'Foreground List Winner' },
            state: { runState: 'RUN_STATE_IDLE' },
          }],
        }));
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const res of heldResponses) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
    return new Promise(resolve => ls.close(resolve));
  });
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => host.close());

  // Start background warmup and wait until its ListConversations RPC is in flight on the LS.
  const warmPromise = host.warmList();
  await warmupStarted;

  // Incoming foreground /list must abort warmupController immediately and return promptly.
  const startedAt = Date.now();
  const listed = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 10 });
  const warmResult = await warmPromise;
  await Promise.race([warmupAbortedPromise, delay(2_000)]);
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['conv-fg-after-warmup']);
  assert.equal(warmResult, null, 'aborted warmList must settle cleanly to null');
  assert.equal(warmupAborted, true, 'coalescedList must abort the in-flight warmup ListConversations request');
  assert.ok(elapsedMs < 4_000, `foreground list + aborted warmup must settle promptly instead of waiting 20s warmup timeout (took ${elapsedMs}ms)`);
  assert.equal(listCount, 2);

  // After warmupController is cleared and foreground list finishes, a subsequent warmList() succeeds normally.
  const secondWarm = await host.warmList();
  assert.equal(secondWarm?.conversations?.length, 1);
  assert.equal(listCount, 3);
});

test('R5 P1-1: boundConversationsDir scans only the bound surface, and async backfill skips known IDs before lstat while honoring waitForIdle and abort', async t => {
  const fixture = await nativeFixture(t);
  const fakeHome = path.join(fixture.root, 'home-p1-1');
  const appConvDir = path.join(fakeHome, '.gemini', 'antigravity', 'conversations');
  const ideConvDir = path.join(fakeHome, '.gemini', 'antigravity-ide', 'conversations');
  const cliConvDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  for (const dir of [appConvDir, ideConvDir, cliConvDir]) fs.mkdirSync(dir, { recursive: true });

  const baseSec = Math.floor(Date.now() / 1000) - 500;
  const writeDb = (dir, id, sec) => {
    const file = path.join(dir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, sec, sec);
    return file;
  };

  const ideRoot = '10000000-0000-4000-8000-000000000001';
  const appExtra = '10000000-0000-4000-8000-000000000002';
  const cliExtra = '10000000-0000-4000-8000-000000000003';
  writeDb(appConvDir, appExtra, baseSec + 10);
  writeDb(cliConvDir, cliExtra, baseSec + 10);
  writeDb(ideConvDir, ideRoot, baseSec + 500);
  for (let i = 1; i <= 35; i++) {
    writeDb(ideConvDir, `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`, baseSec + 100 + i);
  }

  const csrfToken = 'csrf-p1-1-test';
  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (body.conversationId === ideRoot) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: { id: ideRoot, annotations: { title: 'IDE Bound Root' }, state: { runState: 'RUN_STATE_IDLE' } },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: body.conversationId,
            metadata: { parentConversationId: ideRoot },
            annotations: { title: 'Sub' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  // 1. With state.boundConversationsDir set to ideConvDir, listAntigravityConversationsDirect must NEVER scan appConvDir or cliConvDir!
  const listState = createAntigravityListState();
  listState.boundConversationsDir = ideConvDir;
  const touchedDirs = [];
  const syncTouchedDirs = [];
  const origReaddirSync = fs.readdirSync;
  const origLstatSync = fs.lstatSync;
  const origBoundAsyncReaddir = fs.promises.readdir;
  const origBoundAsyncLstat = fs.promises.lstat;
  t.mock.method(fs, 'readdirSync', (target, opts) => {
    syncTouchedDirs.push(String(target));
    touchedDirs.push(String(target));
    return origReaddirSync(target, opts);
  });
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    syncTouchedDirs.push(String(target));
    touchedDirs.push(String(target));
    return origLstatSync(target, opts);
  });
  t.mock.method(fs.promises, 'readdir', (target, opts) => {
    touchedDirs.push(String(target));
    return origBoundAsyncReaddir.call(fs.promises, target, opts);
  });
  t.mock.method(fs.promises, 'lstat', (target, opts) => {
    touchedDirs.push(String(target));
    return origBoundAsyncLstat.call(fs.promises, target, opts);
  });

  const listed = await listAntigravityConversationsDirect({
    lsAddress,
    csrfToken,
    limit: 10,
    env: { USERPROFILE: fakeHome, HOME: fakeHome },
    listState,
  });
  t.mock.restoreAll();
  assert.deepEqual(listed.conversations.map(c => c.conversation_id), [ideRoot]);
  assert.equal(syncTouchedDirs.some(p => p.startsWith(fakeHome)), false, 'boundConversationsDir scan must use async fs.promises');
  assert.equal(touchedDirs.some(p => p.startsWith(appConvDir)), false, 'boundConversationsDir must not scan antigravity surface');
  assert.equal(touchedDirs.some(p => p.startsWith(cliConvDir)), false, 'boundConversationsDir must not scan antigravity-cli surface');
  assert.equal(touchedDirs.some(p => p.startsWith(ideConvDir)), true, 'boundConversationsDir must scan only the bound surface');

  // 2. backfillAntigravityDiskIndex uses async fs.promises (0 lstatSync), skips already-known IDs BEFORE lstat,
  //    honors waitForIdle before & between scan chunks, and aborts mid-scan cleanly.
  const bfDir = path.join(fixture.root, 'bf-conv');
  fs.mkdirSync(bfDir, { recursive: true });
  const knownSub = '30000000-0000-4000-8000-000000000001';
  const knownAttempted = '30000000-0000-4000-8000-000000000002';
  const knownRoot = '30000000-0000-4000-8000-000000000003';
  const knownArchived = '30000000-0000-4000-8000-000000000004';
  const knownNotFound = '30000000-0000-4000-8000-000000000005';
  const skippedFiles = new Set([
    writeDb(bfDir, knownSub, baseSec + 1),
    writeDb(bfDir, knownAttempted, baseSec + 2),
    writeDb(bfDir, knownRoot, baseSec + 3),
    writeDb(bfDir, knownArchived, baseSec + 4),
    writeDb(bfDir, knownNotFound, baseSec + 5),
  ]);
  const freshIds = [];
  for (let i = 1; i <= 18; i++) {
    const id = `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    freshIds.push(id);
    writeDb(bfDir, id, baseSec + 100 + i);
  }

  const bfState = createAntigravityListState();
  bfState.boundConversationsDir = bfDir;
  bfState.subagentIds.add(knownSub);
  bfState.recordKnownRoot(knownRoot);
  const nowPerf = performance.now();
  bfState.archivedCache.set(knownArchived, { mtimeMs: 1, checkedAt: nowPerf });
  bfState.notFoundCache.set(knownNotFound, { mtimeMs: 1, checkedAt: nowPerf });
  const attemptedIds = new Set([knownAttempted]);

  let syncLstatCalls = 0;
  const asyncStattedPaths = [];
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (String(target).startsWith(bfDir)) syncLstatCalls++;
    return origLstatSync(target, opts);
  });
  t.mock.method(fs.promises, 'lstat', (target, opts) => {
    asyncStattedPaths.push(String(target));
    return origAsyncLstat(target, opts);
  });

  let idleWaits = 0;
  const outcome = await backfillAntigravityDiskIndex({
    lsAddress,
    csrfToken,
    listState: bfState,
    attemptedIds,
    maxProbes: 5,
    yieldMs: 0,
    scanChunkSize: 6,
    waitForIdle: async () => { idleWaits++; },
  });
  t.mock.restoreAll();

  assert.equal(syncLstatCalls, 0, 'backfillAntigravityDiskIndex must use async fs.promises.lstat with 0 lstatSync calls');
  for (const skippedPath of skippedFiles) {
    assert.equal(asyncStattedPaths.includes(skippedPath), false, `already-known file must be skipped BEFORE lstat: ${skippedPath}`);
  }
  assert.equal(outcome.scanned, 5);
  assert.equal(outcome.remaining, 13);
  // 18 unskipped files / chunkSize 6 = 3 chunks -> 1 pre-scan waitForIdle + 2 inter-chunk waitForIdle + 5 RPC waitForIdle = 8!
  assert.equal(idleWaits, 8, 'waitForIdle must run before scanning, between scan chunks, and before each RPC');

  // Aborting signal during mid-scan waitForIdle rejects promptly with AbortError before probing any RPC.
  const ac = new AbortController();
  let scanIdleCalls = 0;
  const bfState2 = createAntigravityListState();
  bfState2.boundConversationsDir = bfDir;
  await assert.rejects(
    backfillAntigravityDiskIndex({
      lsAddress,
      csrfToken,
      listState: bfState2,
      maxProbes: 5,
      yieldMs: 0,
      scanChunkSize: 6,
      signal: ac.signal,
      waitForIdle: async sig => {
        scanIdleCalls++;
        if (scanIdleCalls === 2) ac.abort(new DOMException('paused by foreground', 'AbortError'));
        if (sig?.aborted) throw sig.reason;
      },
    }),
    err => err.name === 'AbortError',
  );
  assert.equal(scanIdleCalls, 2);
});

test('R5 P1-3: concurrent antigravity-host.mjs startup deduplicates same lsKey under lock and retries once when stale', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-p1-3-${crypto.randomUUID()}`;
  const ls = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      ['conv-p1-3', { id: 'conv-p1-3', annotations: { title: 'Concurrent Test' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const sidecarScriptPath = fileURLToPath(new URL('../scripts/antigravity-host.mjs', import.meta.url));

  // 1. Spawn 2 real sidecar child processes concurrently for the SAME LS and stateDir.
  const spawnSidecar = () => {
    const child = spawn(process.execPath, [sidecarScriptPath, '--exit-on-stdin-close'], {
      env: {
        ...process.env,
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdout.resume();
    const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return { child, exited, getStderr: () => stderr };
  };

  const c1 = spawnSidecar();
  const c2 = spawnSidecar();

  // Wait until one child exits via dedup_existing (code 0, /already running/i) while the other publishes the sole live record.
  const winnerRace = await Promise.race([
    c1.exited.then(res => ({ idx: 1, ...res })),
    c2.exited.then(res => ({ idx: 2, ...res })),
    delay(15_000).then(() => ({ idx: 0 })),
  ]);
  assert.notEqual(winnerRace.idx, 0, `expected one concurrent sidecar to deduplicate and exit 0; c1=${c1.getStderr()} c2=${c2.getStderr()}`);
  assert.equal(winnerRace.code, 0);
  const loser = winnerRace.idx === 1 ? c1 : c2;
  const survivor = winnerRace.idx === 1 ? c2 : c1;
  assert.match(loser.getStderr(), /already running/i);

  const liveHosts = await getAntigravityHosts({ stateDir: fixture.stateDir });
  assert.equal(liveHosts.length, 1, 'concurrent startup must leave strictly 1 live host record for the same LS');
  assert.equal(liveHosts[0].pid, survivor.child.pid);

  survivor.child.stdin.end();
  const survivorExit = await survivor.exited;
  assert.equal(survivorExit.code, 0);

  // 2. Direct startAntigravityHostServer({ dedupLsKey: true }) rejects with duplicateLsKey when another live PID owns lsKey,
  //    and runAntigravityHostSidecar retries once without dedup if that other live-PID record is unhealthy/stale!
  const staleDir = path.join(fixture.root, 'p1-3-stale-dedup');
  fs.mkdirSync(staleDir, { recursive: true, mode: 0o700 });
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill(); });
  const staleRecord = {
    schemaVersion: 1,
    pid: sleeper.pid,
    port: 1,
    generation: crypto.randomUUID(),
    token: 'b'.repeat(32),
    publishedAt: Date.now(),
    lsKey: computeLsKey(ls.lsAddress, csrfToken),
    callerRoles: true,
    hosts: [],
  };
  const staleHostFile = path.join(staleDir, 'antigravity-host.json');
  fs.writeFileSync(staleHostFile, JSON.stringify(staleRecord));

  await assert.rejects(
    startAntigravityHostServer({
      stateDir: staleDir,
      lsAddress: ls.lsAddress,
      csrfToken,
      env: {},
      dedupLsKey: true,
    }),
    err => err.reason === 'state_busy' && err.duplicateLsKey === true,
  );
  // Registry file was untouched by the aborted duplicate publication.
  assert.equal(JSON.parse(fs.readFileSync(staleHostFile, 'utf8')).generation, staleRecord.generation);

  // Now runAntigravityHostSidecar hits duplicateLsKey, sees staleRecord fail /health, retries once, and publishes a healthy host!
  const staleStdin = new PassThrough();
  const staleSidecarDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: staleDir,
      ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: ['--exit-on-stdin-close'],
    stdin: staleStdin,
    stderr: new PassThrough(),
    livenessIntervalMs: 0,
  });
  const waitHealthy = Date.now() + 5_000;
  let healthyHost = null;
  while (Date.now() < waitHealthy) {
    healthyHost = await findLiveAntigravityHostForLs({ stateDir: staleDir, lsAddress: ls.lsAddress, csrfToken });
    if (healthyHost) break;
    await delay(25);
  }
  assert.ok(healthyHost, 'sidecar must supersede stale/unhealthy same-lsKey record on single retry');
  assert.equal(healthyHost.pid, process.pid);
  staleStdin.end();
  assert.equal(await staleSidecarDone, 0);
});

test('R5 P2-1 + P2-2: host hides untagged internal_error messages, validateCsrfToken rejects non-printable/non-ASCII chars, and readRawHosts retry exhaustion throws state_busy', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-p2-1-${crypto.randomUUID()}`;
  const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });

  // 1. P2-1a: Untagged error thrown inside host request returns generic message without leaking raw error.message.
  const secretLeak = 'RAW_INTERNAL_SECRET_STACK_DETAIL_999';
  const throwingEnv = {};
  Object.defineProperty(throwingEnv, 'ANTIGRAVITY_LS_ADDRESS', {
    enumerable: true,
    get() {
      throw new Error(secretLeak);
    },
  });
  const leakyHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    env: throwingEnv,
  });
  t.after(() => leakyHost.close());

  const published = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'antigravity-host.json'), 'utf8'));
  const rawInternal = await rawPskRequest({
    port: leakyHost.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    url: '/list',
    body: JSON.stringify({ limit: 5 }),
  });
  assert.equal(rawInternal.statusCode, 500);
  assert.equal(rawInternal.json?.reason, 'internal_error');
  assert.equal(rawInternal.json?.message, 'Antigravity host operation failed.');
  assert.equal(rawInternal.text.includes(secretLeak), false, 'untagged internal_error must never echo raw error.message');

  // Tagged errors (e.g. target_unavailable on missing conversation) still forward their tagged message.
  const rawNotFound = await rawPskRequest({
    port: leakyHost.port,
    identity: published.generation,
    tokenHex: published.token,
    generationHeader: published.generation,
    url: '/get',
    body: JSON.stringify({ conversationId: 'does-not-exist' }),
  });
  assert.equal(rawNotFound.statusCode, 404);
  assert.equal(rawNotFound.json?.reason, 'target_unavailable');
  assert.match(rawNotFound.json?.message ?? '', /not found/i);
  await leakyHost.close();

  // 2. P2-1b: validateCsrfToken rejects whitespace, control chars, DEL, and non-ASCII in client.mjs and host.mjs!
  assert.equal(validateCsrfToken('Abc-123_!~'), 'Abc-123_!~');
  for (const badToken of ['', '   ', 'tok with space', 'tok\ttab', 'tok\x00nul', 'tok\x07bell', 'tok\x1fctrl', 'tok\x7fdel', 'tok-é', 'tok\u0080hi', 'tok🦊']) {
    assert.throws(
      () => validateCsrfToken(badToken),
      err => err.reason === 'invalid_argument',
      `validateCsrfToken must reject ${JSON.stringify(badToken)}`,
    );
    await assert.rejects(
      listAntigravityConversationsDirect({ lsAddress: ls.lsAddress, csrfToken: badToken }),
      err => err.reason === 'invalid_argument',
    );
    await assert.rejects(
      findLiveAntigravityHostForLs({ stateDir: fixture.stateDir, lsAddress: ls.lsAddress, csrfToken: badToken }),
      err => err.reason === 'invalid_argument',
    );
    await assert.rejects(
      startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: ls.lsAddress, csrfToken: badToken, env: {} }),
      err => err.reason === 'invalid_argument',
    );
  }

  // 3. P2-2: readRawHosts retry exhaustion throws state_busy (not untagged HOST_CHANGED / EBUSY internal_error)!
  const busyDir = path.join(fixture.root, 'p2-2-busy');
  fs.mkdirSync(busyDir, { recursive: true, mode: 0o700 });
  const busyHostFile = path.join(busyDir, 'antigravity-host.json');
  fs.writeFileSync(busyHostFile, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: 49996,
    generation: crypto.randomUUID(),
    token: 'c'.repeat(32),
    publishedAt: Date.now(),
    hosts: [],
  }));

  // Simulate persistent HOST_CHANGED (fstatSync size mismatch with lstatSync) on both async (with signal) and sync paths!
  const origFstatSync = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    const stat = origFstatSync(fd, opts);
    return {
      ...stat,
      isFile: () => true,
      isSymbolicLink: () => false,
      size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
    };
  });

  const ac = new AbortController();
  await assert.rejects(
    getAntigravityHosts({ stateDir: busyDir, signal: ac.signal }),
    err => err.reason === 'state_busy' && err.code === 'HOST_CHANGED',
    'async readRawHosts retry exhaustion must throw state_busy',
  );
  assert.throws(
    () => inspectAntigravityHostRegistrySync({ stateDir: busyDir }),
    err => err.reason === 'state_busy' && err.code === 'HOST_CHANGED',
    'sync readRawHosts retry exhaustion must throw state_busy',
  );
  t.mock.restoreAll();
});

test('R6 P2-1: backfillAntigravityDiskIndex preserves and skips archivedCache/notFoundCache entries inserted while waitForIdle yields', async t => {
  const fixture = await nativeFixture(t);
  const bfDir = path.join(fixture.root, 'r6-p2-1-bf');
  fs.mkdirSync(bfDir, { recursive: true });
  const baseSec = Math.floor(Date.now() / 1000) - 300;
  const writeDb = (id, sec) => {
    const file = path.join(bfDir, `${id}.db`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, sec, sec);
    return file;
  };

  const initialArchivedId = '50000000-0000-4000-8000-000000000001';
  const initialNotFoundId = '50000000-0000-4000-8000-000000000002';
  const initialArchivedPath = writeDb(initialArchivedId, baseSec + 1);
  const initialNotFoundPath = writeDb(initialNotFoundId, baseSec + 2);
  const chunkIds = [];
  const chunkPathsById = new Map();
  for (let i = 1; i <= 10; i++) {
    const id = `50000000-0000-4000-8000-${String(10 + i).padStart(12, '0')}`;
    chunkIds.push(id);
    chunkPathsById.set(id, writeDb(id, baseSec + 10 + i));
  }

  const csrfToken = 'csrf-r6-p2-1';
  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: body.conversationId,
            metadata: { parentConversationId: '50000000-0000-4000-8000-000000000000' },
            annotations: { title: 'Sub' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  const bfState = createAntigravityListState();
  bfState.boundConversationsDir = bfDir;
  const stattedPaths = new Set();
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (target, opts) => {
    stattedPaths.add(String(target));
    return origAsyncLstat(target, opts);
  });

  let idleCalls = 0;
  let midChunkNotFoundId = null;
  let midChunkNotFoundPath = null;
  const outcome = await backfillAntigravityDiskIndex({
    lsAddress,
    csrfToken,
    listState: bfState,
    maxProbes: 3,
    yieldMs: 0,
    scanChunkSize: 4,
    waitForIdle: async () => {
      idleCalls++;
      if (idleCalls === 1) {
        // Advance performance.now() past backfillAntigravityDiskIndex entry, then simulate a foreground scan
        // populating archivedCache and notFoundCache while waitForIdle yielded.
        await delay(20);
        const freshNow = performance.now();
        bfState.archivedCache.set(initialArchivedId, { mtimeMs: 1, checkedAt: freshNow });
        bfState.notFoundCache.set(initialNotFoundId, { mtimeMs: 1, checkedAt: freshNow });
      } else if (idleCalls === 2) {
        // Inter-chunk waitForIdle: pick one remaining un-statted ID and populate notFoundCache after yielding.
        await delay(20);
        midChunkNotFoundId = chunkIds.find(id => !stattedPaths.has(chunkPathsById.get(id)));
        assert.ok(midChunkNotFoundId, 'expected an un-statted chunk ID during inter-chunk waitForIdle');
        midChunkNotFoundPath = chunkPathsById.get(midChunkNotFoundId);
        bfState.notFoundCache.set(midChunkNotFoundId, { mtimeMs: 1, checkedAt: performance.now() });
      }
    },
  });
  t.mock.restoreAll();

  assert.equal(bfState.archivedCache.has(initialArchivedId), true, 'fresh archivedCache entry inserted during initial waitForIdle must not be evicted');
  assert.equal(bfState.notFoundCache.has(initialNotFoundId), true, 'fresh notFoundCache entry inserted during initial waitForIdle must not be evicted');
  assert.equal(bfState.notFoundCache.has(midChunkNotFoundId), true, 'fresh notFoundCache entry inserted during inter-chunk waitForIdle must not be evicted');
  assert.equal(stattedPaths.has(initialArchivedPath), false, 'fresh archivedCache entry must be skipped before lstat');
  assert.equal(stattedPaths.has(initialNotFoundPath), false, 'fresh notFoundCache entry must be skipped before lstat');
  assert.equal(stattedPaths.has(midChunkNotFoundPath), false, 'inter-chunk notFoundCache entry must be skipped before lstat');
  assert.equal(outcome.scanned, 3);
  assert.equal(outcome.remaining, 6);
});

test('R6 P2-2: runAntigravityHostSidecar retries all three findLiveAntigravityHostForLs sites on transient state_busy within STARTUP_STATE_BUSY_RETRIES', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-r6-p2-2-${crypto.randomUUID()}`;
  const ls = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      ['conv-r6-p2-2', { id: 'conv-r6-p2-2', annotations: { title: 'Busy Retry' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });

  // Helper that forces readRawHosts to exhaust its 1000ms retry loop (throwing state_busy)
  // on specific logical host-registry read indices, leaving all other reads intact.
  const mockHostBusyReads = busyAtLogicalReadIndices => {
    const origOpenSync = fs.openSync;
    const origCloseSync = fs.closeSync;
    const origFstatSync = fs.fstatSync;
    const hostFds = new Set();
    const pendingFaults = new Set(busyAtLogicalReadIndices);
    let logicalRead = 0;
    let activeFaultStart = null;
    let injectedFaults = 0;
    let bypassMock = false;

    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = origOpenSync(target, ...args);
      if (!bypassMock && path.basename(String(target)) === 'antigravity-host.json') hostFds.add(fd);
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => {
      hostFds.delete(fd);
      return origCloseSync(fd);
    });
    t.mock.method(fs, 'fstatSync', (fd, opts) => {
      const stat = origFstatSync(fd, opts);
      if (!hostFds.has(fd)) return stat;
      if (activeFaultStart !== null) {
        if (performance.now() - activeFaultStart < 1100) {
          return {
            ...stat,
            isFile: () => true,
            isSymbolicLink: () => false,
            size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
          };
        }
        activeFaultStart = null;
      }
      logicalRead++;
      if (pendingFaults.delete(logicalRead)) {
        injectedFaults++;
        activeFaultStart = performance.now();
        return {
          ...stat,
          isFile: () => true,
          isSymbolicLink: () => false,
          size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
        };
      }
      return stat;
    });
    return {
      getFaults: () => injectedFaults,
      hasPublishedPid: (dir, expectedPid) => {
        bypassMock = true;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-host.json'), 'utf8'));
          return parsed.pid === expectedPid;
        } catch {
          return false;
        } finally {
          bypassMock = false;
        }
      },
    };
  };

  // Site 1: Pre-publish findLiveAntigravityHostForLs hits transient state_busy -> retries cleanly and starts host!
  {
    const dir = path.join(fixture.root, 'r6-p2-2-site1');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 1,
      pid: 2_147_483_647,
      port: 49991,
      generation: crypto.randomUUID(),
      token: '1'.repeat(32),
      publishedAt: Date.now() - 10_000,
      hosts: [],
    }));
    const fault = mockHostBusyReads([1]);
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const done = runAntigravityHostSidecar({
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dir, ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      argv: ['--exit-on-stdin-close'],
      stdin,
      stderr,
      livenessIntervalMs: 0,
    });
    const waitUntil = Date.now() + 8_000;
    while (Date.now() < waitUntil && !fault.hasPublishedPid(dir, process.pid)) {
      await delay(50);
    }
    t.mock.restoreAll();
    const live = await findLiveAntigravityHostForLs({ stateDir: dir, lsAddress: ls.lsAddress, csrfToken });
    assert.equal(fault.getFaults(), 1, 'Site 1 must have triggered state_busy on pre-publish findLiveAntigravityHostForLs');
    assert.ok(live && live.pid === process.pid, 'Site 1 must recover from pre-publish state_busy and publish host');
    stdin.end();
    assert.equal(await done, 0);
  }

  // Site 2: duplicateLsKey findLiveAntigravityHostForLs hits transient state_busy -> retries cleanly and supersedes stale record!
  {
    const dir = path.join(fixture.root, 'r6-p2-2-site2');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => { if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill(); });
    fs.writeFileSync(path.join(dir, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 1,
      pid: sleeper.pid,
      port: 1,
      generation: crypto.randomUUID(),
      token: '2'.repeat(32),
      publishedAt: Date.now(),
      lsKey: computeLsKey(ls.lsAddress, csrfToken),
      callerRoles: true,
      hosts: [],
    }));
    // Logical read 1: pre-publish findLiveAntigravityHostForLs (clean -> null)
    // Logical read 2: startAntigravityHostServer (clean -> throws duplicateLsKey)
    // Logical read 3: duplicateLsKey findLiveAntigravityHostForLs (state_busy!) -> retries cleanly on read 4!
    const fault = mockHostBusyReads([3]);
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const done = runAntigravityHostSidecar({
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dir, ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      argv: ['--exit-on-stdin-close'],
      stdin,
      stderr,
      livenessIntervalMs: 0,
    });
    const waitUntil = Date.now() + 8_000;
    while (Date.now() < waitUntil && !fault.hasPublishedPid(dir, process.pid)) {
      await delay(50);
    }
    t.mock.restoreAll();
    const live = await findLiveAntigravityHostForLs({ stateDir: dir, lsAddress: ls.lsAddress, csrfToken });
    assert.equal(fault.getFaults(), 1, 'Site 2 must have triggered state_busy on duplicateLsKey findLiveAntigravityHostForLs');
    assert.ok(live && live.pid === process.pid, 'Site 2 must recover from duplicateLsKey state_busy and supersede stale host');
    stdin.end();
    assert.equal(await done, 0);
  }

  // Site 3: state_busy retry's findLiveAntigravityHostForLs hits transient state_busy -> retries cleanly and starts host!
  {
    const dir = path.join(fixture.root, 'r6-p2-2-site3');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 1,
      pid: 2_147_483_647,
      port: 49993,
      generation: crypto.randomUUID(),
      token: '3'.repeat(32),
      publishedAt: Date.now() - 10_000,
      hosts: [],
    }));
    // Logical read 1: pre-publish findLiveAntigravityHostForLs (clean -> null)
    // Logical read 2: startAntigravityHostServer (state_busy!)
    // Logical read 3: afterRetry findLiveAntigravityHostForLs (state_busy!) -> retries cleanly on read 4!
    const fault = mockHostBusyReads([2, 3]);
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const done = runAntigravityHostSidecar({
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dir, ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      argv: ['--exit-on-stdin-close'],
      stdin,
      stderr,
      livenessIntervalMs: 0,
    });
    const waitUntil = Date.now() + 10_000;
    while (Date.now() < waitUntil && !fault.hasPublishedPid(dir, process.pid)) {
      await delay(50);
    }
    t.mock.restoreAll();
    const live = await findLiveAntigravityHostForLs({ stateDir: dir, lsAddress: ls.lsAddress, csrfToken });
    assert.equal(fault.getFaults(), 2, 'Site 3 must have triggered state_busy on both startAntigravityHostServer and afterRetry findLiveAntigravityHostForLs');
    assert.ok(live && live.pid === process.pid, 'Site 3 must recover from afterRetry state_busy and publish host');
    stdin.end();
    assert.equal(await done, 0);
  }
});

test('R7-3 & R7-9: forCaller:true caps /get timeout at 6s across host/direct paths, and outbound sends refuse subagent targets', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const csrfToken = `csrf-r7-host-${crypto.randomUUID()}`;
  const mainId = 'conv-r7-main';
  const subId = 'conv-r7-sub';
  let sendRpcCount = 0;
  let cliSpawns = 0;

  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken && req.headers['x-codeium-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (body.conversationId === mainId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: { id: mainId, annotations: { title: 'Main Conv' }, state: { runState: 'RUN_STATE_IDLE' } },
          }));
          return;
        }
        if (body.conversationId === subId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: {
              id: subId,
              metadata: { parentConversationId: mainId },
              annotations: { title: 'Sub Conv' },
              state: { runState: 'RUN_STATE_IDLE' },
            },
          }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
        sendRpcCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;
  const spyExecFile = () => { cliSpawns++; throw new Error('must not spawn CLI'); };

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    execFileImpl: spyExecFile,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
  });
  t.after(() => host.close());

  // 1. R7-3: forCaller: true caps /get timeout at 6_000ms (both host-proxy client/server and direct LS), while forCaller: false keeps 15_000ms.
  const callLong = startCall({ deadlineMs: 25_000 });
  t.after(() => callLong.dispose());

  const hostDiagDir = path.join(fixture.root, 'diag-r7-3-host');
  fs.mkdirSync(hostDiagDir, { recursive: true, mode: 0o700 });
  await runWithDiagContext({
    stateDir: hostDiagDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'r7_for_caller_host',
    app: 'antigravity',
  }, () => resolveAntigravityTarget({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: mainId,
    signal: callLong.signal,
    forCaller: true,
  }));
  const hostCallerEvents = readDiagnosticEvents({ stateDir: hostDiagDir, limit: 50 });
  const hostReqCaller = hostCallerEvents.find(ev => ev.comp === 'antigravity' && ev.phase === 'host_request');
  assert.ok(hostReqCaller, 'expected client host_request diagnostic for forCaller:true');
  assert.equal(hostReqCaller.budget_ms, 6_000, `forCaller:true host /get must cap budget_ms at 6000 (saw ${hostReqCaller.budget_ms})`);

  // Server-side /get ls_rpc span for forCaller:true must also be capped at 6000ms.
  const serverEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, limit: 100 });
  const serverGetLsRpc = serverEvents.find(ev => ev.comp === 'antigravity' && ev.phase === 'ls_rpc' && ev.budget_ms === 6_000);
  assert.ok(serverGetLsRpc, `expected host server /get ls_rpc span capped at 6000ms; saw ${JSON.stringify(serverEvents)}`);

  // Direct LS path forCaller:true caps budget_ms at 6000ms, while forCaller:false stays 15000ms.
  const directDiagDir = path.join(fixture.root, 'diag-r7-3-direct');
  fs.mkdirSync(directDiagDir, { recursive: true, mode: 0o700 });
  await runWithDiagContext({
    stateDir: directDiagDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'r7_for_caller_direct',
    app: 'antigravity',
  }, () => resolveAntigravityTarget({
    stateDir: fixture.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
    conversationId: mainId,
    signal: callLong.signal,
    forCaller: true,
  }));
  const directCallerRpc = readDiagnosticEvents({ stateDir: directDiagDir, limit: 50 })
    .find(ev => ev.comp === 'antigravity' && ev.phase === 'ls_rpc');
  assert.ok(directCallerRpc);
  assert.equal(directCallerRpc.budget_ms, 6_000, `direct LS forCaller:true /get must cap budget_ms at 6000 (saw ${directCallerRpc.budget_ms})`);

  const nonCallerDiagDir = path.join(fixture.root, 'diag-r7-3-noncaller');
  fs.mkdirSync(nonCallerDiagDir, { recursive: true, mode: 0o700 });
  await runWithDiagContext({
    stateDir: nonCallerDiagDir,
    env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
    comp: 'antigravity',
    op: 'r7_non_caller_host',
    app: 'antigravity',
  }, () => resolveAntigravityTarget({
    stateDir: fixture.stateDir,
    env: {},
    conversationId: mainId,
    signal: callLong.signal,
    forCaller: false,
  }));
  const nonCallerReq = readDiagnosticEvents({ stateDir: nonCallerDiagDir, limit: 50 })
    .find(ev => ev.comp === 'antigravity' && ev.phase === 'host_request');
  assert.ok(nonCallerReq);
  assert.equal(nonCallerReq.budget_ms, 15_000, 'non-caller /get keeps default 15000ms budget');

  // 2. R7-9: Refuse Antigravity subagent targets across deliver(), host /send, and direct sendToAntigravity!
  const isSubagentTargetRefused = err =>
    err?.reason === 'target_unavailable' &&
    err?.deliveryUnknown === false &&
    /Cannot message an Antigravity subagent conversation/i.test(err.message);

  // 2a. antigravityProvider.deliver (used by send & panel_send) refuses BEFORE commit() runs.
  let commitRan = false;
  await assert.rejects(
    antigravityProvider.deliver({
      route: { from: { kind: 'codex', id: 'thread-1' }, to: { kind: 'antigravity', id: subId } },
      messageId: 'msg-sub-1',
      message: 'hello subagent',
      who: { kind: 'codex', id: 'thread-1' },
      context: {},
      config: { stateDir: fixture.stateDir, env: {}, platform: process.platform },
      commit: fn => { commitRan = true; return fn(); },
    }),
    isSubagentTargetRefused,
    'antigravityProvider.deliver must refuse subagent targets before commit',
  );
  assert.equal(commitRan, false, 'commit must not run when target is a subagent');

  // 2b. sendToAntigravity via host proxy (/send) refuses subagent target.
  await assert.rejects(
    sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: subId, text: 'nope via host' }),
    isSubagentTargetRefused,
    'host:/send must refuse subagent targets',
  );

  // 2c. sendToAntigravity via direct LS env refuses subagent target.
  await assert.rejects(
    sendToAntigravity({
      stateDir: fixture.stateDir,
      env: { ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      conversationId: subId,
      text: 'nope direct',
      execFileImpl: spyExecFile,
    }),
    isSubagentTargetRefused,
    'direct sendToAntigravity must refuse subagent targets',
  );

  assert.equal(sendRpcCount, 0, 'refused subagent targets must deliver 0 messages over Connect RPC');
  assert.equal(cliSpawns, 0, 'refused subagent targets must spawn 0 CLI processes');

  // 2d. Main root conversation still delivers normally.
  const mainSent = await sendToAntigravity({ stateDir: fixture.stateDir, env: {}, conversationId: mainId, text: 'hello main' });
  assert.equal(mainSent.status, 'submitted');
  assert.equal(sendRpcCount, 1);
});

test('R8-7 & R8-9: host server raises TLS/header timeouts, pre-write HTTP 408 maps to route_unverified, and ANTIGRAVITY_NON_LOOPBACK avoids hostState timeout', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-r8-host';

  // 1. R8-7a (C2 P2-4): startAntigravityHostServer configures handshakeTimeout=10_000 and headersTimeout=15_000.
  {
    const origCreateServer = https.createServer;
    let capturedOpts = null;
    let capturedServer = null;
    const spyCreate = t.mock.method(https, 'createServer', (opts, ...rest) => {
      capturedOpts = opts;
      capturedServer = origCreateServer.call(https, opts, ...rest);
      return capturedServer;
    });
    const hostStateDir = path.join(fixture.root, 'host-timeouts');
    const host = await startAntigravityHostServer({
      stateDir: hostStateDir,
      lsAddress: '127.0.0.1:45558',
      csrfToken,
      env: {},
    });
    spyCreate.mock.restore();
    t.after(() => host.close());
    assert.equal(capturedOpts?.handshakeTimeout, 10_000, 'startAntigravityHostServer must set handshakeTimeout: 10_000');
    assert.equal(capturedServer?.headersTimeout, 15_000, 'startAntigravityHostServer must set server.headersTimeout = 15_000');
  }

  // 2. R8-7b (C2 P2-4): Pre-write HTTP 408 (empty body as emitted by Node headersTimeout) maps to route_unverified, NOT protocol_incompatible;
  //    post-write HTTP 408 on /send still maps to delivery_unconfirmed (deliveryUnknown: true).
  {
    const dir408 = path.join(fixture.root, 'host-408');
    await registerTestHost(t, {
      stateDir: dir408,
      lsAddress: '127.0.0.1:45559',
      csrfToken,
      respond(req, res) {
        if (req.url === '/send' && req.headers.expect === '100-continue') {
          // Reject before 100-continue body write (pre-write 408).
          res.writeHead(408, { Connection: 'close' });
          res.end();
          return;
        }
        req.resume();
        req.on('end', () => {
          res.writeHead(408, { Connection: 'close' });
          res.end();
        });
      },
    });

    const probed408 = await probeAntigravityHost({ stateDir: dir408, env: {} });
    assert.equal(probed408.reachable, false);
    assert.equal(probed408.reason, 'route_unverified', 'pre-write HTTP 408 on /health must map to route_unverified');

    await assert.rejects(
      listAntigravityConversations({ stateDir: dir408, env: {}, limit: 10 }),
      err => err?.reason === 'route_unverified' && err?.deliveryUnknown === false,
      'pre-write HTTP 408 on /list must map to route_unverified',
    );

    // Small /send writes body after secureConnect -> wrote=true -> HTTP 408 stays delivery_unconfirmed (deliveryUnknown: true).
    await assert.rejects(
      sendToAntigravity({ stateDir: dir408, env: {}, conversationId: 'conv-408', text: 'short body' }),
      err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true,
      'post-write HTTP 408 on /send must remain delivery_unconfirmed',
    );

    // Large /send (> EXPECT_CONTINUE_BYTES = 16_384) rejected with 408 before 100-continue -> !wrote -> route_unverified (deliveryUnknown: false).
    await assert.rejects(
      sendToAntigravity({ stateDir: dir408, env: {}, conversationId: 'conv-408', text: 'x'.repeat(20_000) }),
      err => err?.reason === 'route_unverified' && err?.deliveryUnknown === false,
      'pre-write Expect: 100-continue HTTP 408 on /send must map to route_unverified (deliveryUnknown: false)',
    );
  }

  // 3. R8-9a (C2 P2-6): ANTIGRAVITY_NON_LOOPBACK in probeAntigravityHost (direct and host mode) never sets hostState:'timeout'.
  {
    const origLookup = dns.lookup;
    const poisonLookup = t.mock.method(dns, 'lookup', (host, opts, cb) => {
      if (String(host).toLowerCase() !== 'localhost') {
        return origLookup(host, opts, cb);
      }
      const callback = typeof opts === 'function' ? opts : cb;
      const options = typeof opts === 'function' ? {} : (opts || {});
      if (options.all) callback(null, [{ address: '198.51.100.7', family: 4 }]);
      else callback(null, '198.51.100.7', 4);
    });
    try {
      const directProbe = await probeAntigravityHost({
        stateDir: fixture.stateDir,
        env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:45560', ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      });
      assert.equal(directProbe.reachable, false);
      assert.equal(directProbe.reason, 'route_unverified');
      assert.equal(directProbe.hostState, 'non_loopback', 'direct ANTIGRAVITY_NON_LOOPBACK must not set hostState: timeout');

      const directDoc = await antigravityProvider.doctor(
        { signal: undefined },
        { stateDir: fixture.stateDir, env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:45560', ANTIGRAVITY_CSRF_TOKEN: csrfToken } },
        { who: { kind: 'codex', transport: 'desktop', threadId: 't1' } },
      );
      assert.equal(directDoc.diagnosis?.reason, 'route_unverified');
      assert.match(directDoc.diagnosis?.next_action ?? '', /127\.0\.0\.1|localhost/i);
      assert.doesNotMatch(directDoc.diagnosis?.next_action ?? '', /busy under load/i);

      // Registered host whose LS address is localhost:<port> also surfaces hostState:'non_loopback' (NOT 'timeout').
      const nonLoopHostDir = path.join(fixture.root, 'host-non-loopback');
      const host = await startAntigravityHostServer({
        stateDir: nonLoopHostDir,
        lsAddress: 'localhost:45560',
        csrfToken,
        env: {},
      });
      t.after(() => host.close());
      const hostProbe = await probeAntigravityHost({ stateDir: nonLoopHostDir, env: {} });
      assert.equal(hostProbe.reachable, false);
      assert.equal(hostProbe.reason, 'route_unverified');
      assert.equal(hostProbe.hostState, 'non_loopback', 'host-mode ANTIGRAVITY_NON_LOOPBACK must not set hostState: timeout');
    } finally {
      poisonLookup.mock.restore();
    }
  }
});

test('R9 C1 P1-1 / P2-1 / P2-2 / P2-3: sidecar stdin error guard, unlink sharing retry, busy-LS dedup, and coalescedList retry', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-r9-c1-${crypto.randomUUID()}`;
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version.split('+')[0];

  // 1. C1 P1-1: Broken stdin error emitted during await host.close() never crashes sidecar before removing
  //    antigravity-host.json; shutdown() pauses/unrefs stdin immediately; error guard detaches after setImmediate.
  {
    const dir = path.join(fixture.root, 'r9-p1-1-stdin');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(dir, 'antigravity-host.json');
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    let pauseCalls = 0;
    let unrefCalls = 0;
    let pausedBeforeUnlink = false;
    let unrefdBeforeUnlink = false;
    const origPause = stdin.pause.bind(stdin);
    stdin.pause = () => { pauseCalls++; return origPause(); };
    stdin.unref = () => { unrefCalls++; return stdin; };

    const sidecarDone = runAntigravityHostSidecar({
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dir, ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      argv: ['--exit-on-stdin-close'],
      stdin,
      stderr,
      livenessIntervalMs: 0,
    });
    const waitUp = Date.now() + 5_000;
    while (!fs.existsSync(hostFile) && Date.now() < waitUp) await delay(20);
    assert.equal(fs.existsSync(hostFile), true);

    // Emit an async stdin pipe error during host.close()'s unlinkSync of antigravity-host.json!
    const origUnlink = fs.unlinkSync;
    let injectedStdinError = false;
    const mockUnlink = t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(hostFile) && !injectedStdinError) {
        injectedStdinError = true;
        pausedBeforeUnlink = pauseCalls > 0;
        unrefdBeforeUnlink = unrefCalls > 0;
        stdin.emit('error', Object.assign(new Error('broken pipe during host.close'), { code: 'EPIPE' }));
      }
      return origUnlink(target, ...rest);
    });
    try {
      stdin.end();
      const exitCode = await sidecarDone;
      assert.equal(exitCode, 0, 'sidecar must exit 0 cleanly despite stdin error during host.close()');
      // Even a nextTick error right after return is absorbed before setImmediate detaches the guard.
      stdin.emit('error', Object.assign(new Error('late EPIPE'), { code: 'EPIPE' }));
    } finally {
      mockUnlink.mock.restore();
    }
    assert.equal(injectedStdinError, true, 'expected stdin error injection during host.close()');
    assert.equal(pausedBeforeUnlink, true, 'shutdown() must call stdin.pause() before host.close() finishes');
    assert.equal(unrefdBeforeUnlink, true, 'shutdown() must call stdin.unref() before host.close() finishes');
    assert.equal(fs.existsSync(hostFile), false, 'antigravity-host.json must be removed even if stdin errors during close()');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stdin.listenerCount('error'), 0, 'ignoreStdinError must detach on setImmediate after sidecar return');
  }

  // 2. C1 P2-1: unlinkWithSharingRetry retries transient Windows sharing errors in close() and clearAntigravityHostLsExited(),
  //    and ignores ENOENT cleanly on all platforms.
  {
    const dir = path.join(fixture.root, 'r9-p2-1-unlink');
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const host = await startAntigravityHostServer({ stateDir: dir, lsAddress: ls.lsAddress, csrfToken, env: {} });
    const hostFile = path.join(dir, 'antigravity-host.json');
    const callersDir = path.join(dir, 'antigravity-callers');
    const lsExitedFile = path.join(callersDir, 'ls-exited.json');
    fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(lsExitedFile, JSON.stringify({ schemaVersion: 1, exitedAt: Date.now(), reason: 'ls_unreachable' }));

    const origUnlink = fs.unlinkSync;
    let hostUnlinkAttempts = 0;
    let exitedUnlinkAttempts = 0;
    const mockUnlink = t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
      const resolved = path.resolve(String(target));
      if (process.platform === 'win32' && resolved === path.resolve(lsExitedFile)) {
        exitedUnlinkAttempts++;
        if (exitedUnlinkAttempts <= 2) throw Object.assign(new Error('sharing lock'), { code: 'EBUSY' });
      }
      if (process.platform === 'win32' && resolved === path.resolve(hostFile)) {
        hostUnlinkAttempts++;
        if (hostUnlinkAttempts <= 2) throw Object.assign(new Error('sharing lock'), { code: 'EPERM' });
      }
      return origUnlink(target, ...rest);
    });
    try {
      clearAntigravityHostLsExited(dir);
      assert.equal(fs.existsSync(lsExitedFile), false, 'clearAntigravityHostLsExited must remove ls-exited.json after transient sharing errors');
      if (process.platform === 'win32') {
        assert.equal(exitedUnlinkAttempts, 3, 'clearAntigravityHostLsExited must retry EBUSY until unlink succeeds');
      }
      // Calling again when ENOENT is a clean no-op.
      assert.doesNotThrow(() => clearAntigravityHostLsExited(dir));
      await host.close();
      assert.equal(fs.existsSync(hostFile), false, 'close() must remove antigravity-host.json after transient sharing errors');
      if (process.platform === 'win32') {
        assert.equal(hostUnlinkAttempts, 3, 'close() must retry EPERM until antigravity-host.json unlink succeeds');
      }
    } finally {
      mockUnlink.mock.restore();
    }
  }

  // 3. C1 P2-2: findLiveAntigravityHostForLs treats authenticated callerRoles:true same-lsKey host reporting
  //    transient LS timeout (lsReason: 'route_unverified') as live for dedup, while superseding other lsReasons & legacy hosts.
  {
    const dirBusy = path.join(fixture.root, 'r9-p2-2-busy');
    await registerTestHost(t, {
      stateDir: dirBusy,
      lsAddress: '127.0.0.1:45571',
      csrfToken,
      respond(req, res) {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, callerRoles: true, lsReachable: false, lsReason: 'route_unverified', version }));
        });
      },
    });
    const busyRec = JSON.parse(fs.readFileSync(path.join(dirBusy, 'antigravity-host.json'), 'utf8'));
    const foundBusy = await findLiveAntigravityHostForLs({ stateDir: dirBusy, lsAddress: '127.0.0.1:45571', csrfToken });
    assert.ok(foundBusy && foundBusy.generation === busyRec.generation, 'callerRoles:true host with lsReason=route_unverified must be deduplicated as live');

    const dirDead = path.join(fixture.root, 'r9-p2-2-unavail');
    await registerTestHost(t, {
      stateDir: dirDead,
      lsAddress: '127.0.0.1:45572',
      csrfToken,
      respond(req, res) {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, callerRoles: true, lsReachable: false, lsReason: 'route_unavailable', version }));
        });
      },
    });
    assert.equal(
      await findLiveAntigravityHostForLs({ stateDir: dirDead, lsAddress: '127.0.0.1:45572', csrfToken }),
      null,
      'lsReason=route_unavailable must still be superseded',
    );

    const dirLegacy = path.join(fixture.root, 'r9-p2-2-legacy');
    await registerTestHost(t, {
      stateDir: dirLegacy,
      lsAddress: '127.0.0.1:45573',
      csrfToken,
      respond(req, res) {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, lsReachable: false, lsReason: 'route_unverified', version }));
        });
      },
    });
    assert.equal(
      await findLiveAntigravityHostForLs({ stateDir: dirLegacy, lsAddress: '127.0.0.1:45573', csrfToken }),
      null,
      'legacy host without callerRoles:true must still be superseded even on route_unverified',
    );
  }

  // 4. C1 P2-3: Coalesced /list caller that joined an expiring in-flight scan retries once when >= 1_000ms of its
  //    own budget remain, does not loop on second route_unverified, and does not retry when < 1_000ms remain.
  {
    let listAttempt = 0;
    let stallSecondToo = false;
    const ls = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          listAttempt++;
          if (listAttempt === 1 || stallSecondToo) {
            // Hang past the 1_400ms first caller budget so the coalesced scan rejects with route_unverified.
            const timer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ conversations: [] }));
              }
            }, 5_000);
            timer.unref?.();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversations: [
              { id: 'conv-r9-retry-win', annotations: { title: 'Retry Win' }, state: { runState: 'RUN_STATE_IDLE' } },
            ],
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls.close(resolve)));
    const lsAddress = `127.0.0.1:${ls.address().port}`;
    const dir = path.join(fixture.root, 'r9-p2-3-coalesce');
    const host = await startAntigravityHostServer({ stateDir: dir, lsAddress, csrfToken, env: {} });
    t.after(() => host.close());
    const hostRec = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-host.json'), 'utf8'));
    const postList = payload => new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload), 'utf8');
      const psk = Buffer.from(hostRec.token, 'hex');
      const req = https.request({
        host: '127.0.0.1',
        port: hostRec.port,
        method: 'POST',
        path: '/list',
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'PSK-AES128-GCM-SHA256',
        pskCallback: () => ({ identity: hostRec.generation, psk }),
        checkServerIdentity: () => undefined,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'x-bridge-generation': hostRec.generation,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch (err) {
            reject(err);
          }
        });
      });
      req.on('error', reject);
      req.end(data);
    });

    // Caller A starts a 1_500ms scan at t=0; Caller B joins at t=1_200ms with 1_500ms budget -> ~1_200ms left when A times out -> retries once and wins!
    const callA = postList({ limit: 10, budgetMs: 1_500 });
    await delay(1_200);
    const callB = postList({ limit: 10, budgetMs: 1_500 });
    const [resA, resB] = await Promise.all([callA, callB]);
    assert.equal(resA.body.ok, false, 'initial non-coalesced caller A must reject without retrying');
    assert.equal(resA.body.reason, 'route_unverified');
    assert.equal(resB.body.ok, true, 'coalesced caller B must retry once with remaining budget and succeed');
    assert.deepEqual(resB.body.result.conversations.map(c => c.conversation_id), ['conv-r9-retry-win']);
    assert.equal(listAttempt, 2, 'coalesced retry must issue exactly one fresh ListConversations attempt');

    // Fresh host (empty lastSnapshot) for remaining < 1_000ms (no retry) and allowRetry:false (at most 1 retry).
    const dir2 = path.join(fixture.root, 'r9-p2-3-coalesce-2');
    const host2 = await startAntigravityHostServer({ stateDir: dir2, lsAddress, csrfToken, env: {} });
    t.after(() => host2.close());
    const hostRec2 = JSON.parse(fs.readFileSync(path.join(dir2, 'antigravity-host.json'), 'utf8'));
    const postList2 = payload => new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload), 'utf8');
      const psk = Buffer.from(hostRec2.token, 'hex');
      const req = https.request({
        host: '127.0.0.1',
        port: hostRec2.port,
        method: 'POST',
        path: '/list',
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'PSK-AES128-GCM-SHA256',
        pskCallback: () => ({ identity: hostRec2.generation, psk }),
        checkServerIdentity: () => undefined,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'x-bridge-generation': hostRec2.generation,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch (err) {
            reject(err);
          }
        });
      });
      req.on('error', reject);
      req.end(data);
    });

    // When remaining budget < 1_000ms (Caller D joins near t=100ms on a 1_400ms scan), Caller D does NOT retry!
    listAttempt = 0;
    stallSecondToo = true;
    const callC = postList2({ limit: 10, budgetMs: 1_400 });
    await delay(100);
    const callD = postList2({ limit: 10, budgetMs: 1_400 });
    const [resC, resD] = await Promise.all([callC, callD]);
    assert.equal(resC.body.ok, false);
    assert.equal(resC.body.reason, 'route_unverified');
    assert.equal(resD.body.ok, false);
    assert.equal(resD.body.reason, 'route_unverified');
    assert.equal(listAttempt, 1, 'coalesced caller with <1000ms remaining must not trigger a retry');

    // When retry ALSO times out with route_unverified, allowRetry:false ensures at most 1 retry (never loops)!
    listAttempt = 0;
    const callE = postList2({ limit: 10, budgetMs: 1_400 });
    await delay(1_150);
    const callF = postList2({ limit: 10, budgetMs: 1_400 });
    const [resE, resF] = await Promise.all([callE, callF]);
    assert.equal(resE.body.ok, false);
    assert.equal(resE.body.reason, 'route_unverified');
    assert.equal(resF.body.ok, false);
    assert.equal(resF.body.reason, 'route_unverified');
    assert.equal(listAttempt, 2, 'coalesced retry with allowRetry:false must stop after one retry');
  }
});

test('R10 C1 P1-1 / P1-2 / P2-1 / P2-2 / P2-4 / P2-5 / P2-6: corrupt host JSON healing, monotonic publishedAt, secret-free dedup error, pins retry, env case/platform forwarding, post-listen error guard, and invalid_config doctor', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  const csrfToken = `csrf-r10-host-${crypto.randomUUID()}`;
  const ls = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken && req.headers['x-codeium-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversations: [{ id: 'conv-r10-1', annotations: { title: 'R10 Conv' }, state: { runState: 'RUN_STATE_IDLE' } }],
        }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (body.conversationId === 'conv-r10-1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversation: { id: 'conv-r10-1', annotations: { title: 'R10 Conv' }, state: { runState: 'RUN_STATE_IDLE' } },
          }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  // 1. C1 P1-1: 0-byte / truncated antigravity-host.json stays fail-closed for read-only callers
  //    (tagged HOST_JSON_CORRUPT), heals cleanly on startAntigravityHostServer & sidecar startup,
  //    while non-JSON failures (future schemaVersion, oversized) remain fail-closed!
  {
    const dirZero = path.join(fixture.root, 'r10-corrupt-zero');
    fs.mkdirSync(dirZero, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirZero, 'antigravity-host.json'), '');
    assert.throws(
      () => inspectAntigravityHostRegistrySync({ stateDir: dirZero }),
      err => err?.reason === 'state_unavailable' && err?.code === 'HOST_JSON_CORRUPT',
    );
    const probeCorrupt = await probeAntigravityHost({ stateDir: dirZero, env: {} });
    assert.equal(probeCorrupt.reachable, false);
    assert.equal(probeCorrupt.reason, 'state_unavailable');

    const healed1 = await startAntigravityHostServer({ stateDir: dirZero, lsAddress, csrfToken, env: {} });
    t.after(() => healed1.close());
    const liveAfterZero = await getAntigravityHosts({ stateDir: dirZero });
    assert.equal(liveAfterZero.length, 1);
    assert.equal(liveAfterZero[0].generation, healed1.generation);

    // Truncated JSON heals via runAntigravityHostSidecar (findLiveHostForStartup catches HOST_JSON_CORRUPT).
    const dirTrunc = path.join(fixture.root, 'r10-corrupt-trunc');
    fs.mkdirSync(dirTrunc, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirTrunc, 'antigravity-host.json'), '{"schemaVersion":1,"pid":');
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const sidecarPromise = runAntigravityHostSidecar({
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: dirTrunc,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      argv: ['--exit-on-stdin-close'],
      stdin,
      stderr,
      livenessIntervalMs: 0,
    });
    let liveSidecar = [];
    for (let i = 0; i < 60; i++) {
      try {
        liveSidecar = await getAntigravityHosts({ stateDir: dirTrunc });
        if (liveSidecar.length === 1) break;
      } catch { /* still healing */ }
      await delay(25);
    }
    assert.equal(liveSidecar.length, 1, 'sidecar startup must heal truncated antigravity-host.json');
    stdin.end();
    assert.equal(await sidecarPromise, 0);

    // Future schemaVersion (validateRegistry error) and oversized file remain untagged and fail-closed!
    const dirSchema = path.join(fixture.root, 'r10-schema-v2');
    fs.mkdirSync(dirSchema, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirSchema, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 2, pid: process.pid, port: 12345, generation: crypto.randomUUID(),
      token: 'a'.repeat(32), publishedAt: Date.now(),
    }));
    assert.throws(
      () => inspectAntigravityHostRegistrySync({ stateDir: dirSchema }),
      err => err?.reason === 'state_unavailable' && err?.code !== 'HOST_JSON_CORRUPT',
    );
    await assert.rejects(
      startAntigravityHostServer({ stateDir: dirSchema, lsAddress, csrfToken, env: {} }),
      err => err?.reason === 'state_unavailable' && err?.code !== 'HOST_JSON_CORRUPT',
    );

    const dirOversized = path.join(fixture.root, 'r10-oversized');
    fs.mkdirSync(dirOversized, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirOversized, 'antigravity-host.json'), ' '.repeat(20_000));
    await assert.rejects(
      startAntigravityHostServer({ stateDir: dirOversized, lsAddress, csrfToken, env: {} }),
      err => err?.reason === 'state_unavailable' && err?.code !== 'HOST_JSON_CORRUPT',
    );
  }

  // 2. C1 P1-2: Monotonic publishedAt under backward NTP jump + MAX_SAFE_INTEGER clamp + writeLsExitedMarker clamp.
  {
    const dirMono = path.join(fixture.root, 'r10-monotonic');
    fs.mkdirSync(dirMono, { recursive: true, mode: 0o700 });
    const futureTs = Date.now() + 600_000;
    const priorHost = {
      schemaVersion: 1,
      pid: process.pid,
      port: 65001,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt: futureTs,
      lsKey: computeLsKey('127.0.0.1:65002', 'other-csrf'),
      callerRoles: true,
    };
    fs.writeFileSync(path.join(dirMono, 'antigravity-host.json'), JSON.stringify({ ...priorHost, hosts: [] }));
    const h1 = await startAntigravityHostServer({ stateDir: dirMono, lsAddress, csrfToken, env: {} });
    t.after(() => h1.close());
    const hosts1 = await getAntigravityHosts({ stateDir: dirMono });
    assert.equal(hosts1[0].generation, h1.generation, 'new host must sort first despite existing future publishedAt');
    assert.equal(hosts1[0].publishedAt, futureTs + 1);

    // Clamp at Number.MAX_SAFE_INTEGER when existing publishedAt is already MAX_SAFE_INTEGER.
    const dirMax = path.join(fixture.root, 'r10-max-safe');
    fs.mkdirSync(dirMax, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirMax, 'antigravity-host.json'), JSON.stringify({
      ...priorHost,
      generation: crypto.randomUUID(),
      publishedAt: Number.MAX_SAFE_INTEGER,
      hosts: [],
    }));
    const hMax = await startAntigravityHostServer({ stateDir: dirMax, lsAddress, csrfToken, env: {} });
    t.after(() => hMax.close());
    const hostsMax = await getAntigravityHosts({ stateDir: dirMax });
    const foundMax = hostsMax.find(item => item.generation === hMax.generation);
    assert.equal(foundMax?.publishedAt, Number.MAX_SAFE_INTEGER);

    // writeLsExitedMarker clamps fallback Date.now() <= 0 to >= 1.
    const dirExited = path.join(fixture.root, 'r10-ls-exited-clamp');
    const hExited = await startAntigravityHostServer({ stateDir: dirExited, lsAddress, csrfToken, env: {} });
    const origDateNow = Date.now;
    t.mock.method(Date, 'now', () => 0);
    try {
      await hExited.close({ reason: 'ls_unreachable' });
    } finally {
      Date.now = origDateNow;
      t.mock.restoreAll();
    }
    const markerPath = path.join(dirExited, 'antigravity-callers', 'ls-exited.json');
    const markerJson = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(markerJson.exitedAt, 1, 'writeLsExitedMarker must clamp non-positive Date.now() to >= 1');
    assert.equal(claimAntigravityHostLsExitedOnce({ stateDir: dirExited }), true);
  }

  // 3. C1 P2-1: duplicateLsKey error never attaches existingHost or TLS-PSK token.
  {
    const dirDedup = path.join(fixture.root, 'r10-dedup-secret');
    fs.mkdirSync(dirDedup, { recursive: true, mode: 0o700 });
    const secretToken = crypto.randomBytes(16).toString('hex');
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    t.after(() => { try { sibling.kill(); } catch {} });
    fs.writeFileSync(path.join(dirDedup, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 1,
      pid: sibling.pid,
      port: 65010,
      generation: crypto.randomUUID(),
      token: secretToken,
      publishedAt: Date.now(),
      lsKey: computeLsKey(lsAddress, csrfToken),
      callerRoles: true,
      hosts: [],
    }));
    await assert.rejects(
      startAntigravityHostServer({ stateDir: dirDedup, lsAddress, csrfToken, env: {}, dedupLsKey: true }),
      err => {
        assert.equal(err?.reason, 'state_busy');
        assert.equal(err?.duplicateLsKey, true);
        assert.equal('existingHost' in err, false, 'duplicateLsKey error must not attach existingHost');
        assert.equal(JSON.stringify(err).includes(secretToken), false, 'duplicateLsKey error must not leak PSK token');
        return true;
      },
    );
  }

  // 4. C1 P2-2: readAntigravityHostPins retries open/read change and Windows sharing errors (with min-2 retry floor).
  {
    const pinsDir = path.join(fixture.root, 'r10-pins-retry');
    fs.mkdirSync(pinsDir, { recursive: true });
    const pinsFile = path.join(pinsDir, 'mcp-source.json');
    const pinnedState = path.join(fixture.root, 'r10-pinned-state');
    fs.writeFileSync(pinsFile, JSON.stringify({
      mcpServers: {
        'multi-agent-bridge': {
          env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedState },
        },
      },
    }));

    // 4a. Transient 'read' phase mismatch (lstatSync reports changed mtimeNs on the post-read stat twice, then succeeds).
    const origLstat = fs.lstatSync;
    let fileLstatCalls = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      const stat = origLstat(target, opts);
      if (path.resolve(String(target)) === path.resolve(pinsFile) && opts?.bigint) {
        fileLstatCalls++;
        if (fileLstatCalls === 2 || fileLstatCalls === 4) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeNs: stat.mtimeNs + 1n });
        }
      }
      return stat;
    });
    try {
      const pins = readAntigravityHostPins(pinsFile);
      assert.equal(pins.MULTI_AGENT_BRIDGE_STATE_DIR, pinnedState);
      assert.equal(fileLstatCalls, 6, 'readAntigravityHostPins must retry transient read-phase changes');
    } finally {
      t.mock.restoreAll();
    }

    // 4b. Windows sharing error with min-2 retry floor even when clock exceeds 350ms budget.
    if (process.platform === 'win32') {
      const origOpen = fs.openSync;
      const origPerfNow = performance.now.bind(performance);
      let openBusy = 0;
      let perfTicks = 0;
      t.mock.method(fs, 'openSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(pinsFile) && openBusy < 2) {
          openBusy++;
          throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
        }
        return origOpen(target, ...rest);
      });
      t.mock.method(performance, 'now', () => {
        perfTicks++;
        return perfTicks === 1 ? 1000 : 1000 + 5000;
      });
      try {
        const pins = readAntigravityHostPins(pinsFile);
        assert.equal(pins.MULTI_AGENT_BRIDGE_STATE_DIR, pinnedState);
        assert.equal(openBusy, 2, 'readAntigravityHostPins must retry Windows sharing errors at least twice');
      } finally {
        t.mock.restoreAll();
      }
      void origPerfNow;
    }
  }

  // 5. C1 P2-4: case-insensitive last-key direct env in host.mjs + platform forwarding in scripts/antigravity-host.mjs.
  {
    const winDirectEnv = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      antigravity_ls_address: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'wrong-first-token',
      antigravity_csrf_token: csrfToken,
    };
    const listed = await listAntigravityConversations({ env: winDirectEnv, platform: 'win32' });
    assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['conv-r10-1']);
    const resolved = await resolveAntigravityTarget({ env: winDirectEnv, conversationId: 'conv-r10-1', platform: 'win32' });
    assert.equal(resolved.target.conversation_id, 'conv-r10-1');
    const sent = await sendToAntigravity({ env: winDirectEnv, conversationId: 'conv-r10-1', text: 'hi win env', platform: 'win32' });
    assert.equal(sent.status, 'submitted');
    const probed = await probeAntigravityHost({ env: winDirectEnv, binary: { command: process.execPath, prefixArgs: [] }, platform: 'win32' });
    assert.equal(probed.reachable, true);
    assert.equal(probed.mode, 'direct');

    // Empty last-key override disables direct env on win32 (falls through to empty stateDir -> absent host).
    const emptyStateDir = path.join(fixture.root, 'r10-empty-state');
    const clearedProbe = await probeAntigravityHost({
      stateDir: emptyStateDir,
      env: { ANTIGRAVITY_LS_ADDRESS: lsAddress, antigravity_ls_address: '', ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      binary: { command: process.execPath, prefixArgs: [] },
      platform: 'win32',
    });
    assert.equal(clearedProbe.mode, 'none');
    assert.equal(clearedProbe.hostState, 'absent');

    // scripts/antigravity-host.mjs forwards platform to hasUnsafeNodeDebug & defaultStateDir.
    const stderrWinDebug = new PassThrough();
    const exitWinDebug = await runAntigravityHostSidecar({
      env: {
        node_debug: 'http',
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      argv: [],
      stderr: stderrWinDebug,
      platform: 'win32',
    });
    assert.equal(exitWinDebug, 1, 'sidecar with platform:win32 must reject lowercase node_debug=http');

    const sidecarCaseDir = path.join(fixture.root, 'r10-sidecar-case-dir');
    const stdinCase = new PassThrough();
    const stderrCase = new PassThrough();
    const sidecarCaseDone = runAntigravityHostSidecar({
      env: {
        node_debug: 'http', // ignored on linux!
        MULTI_AGENT_BRIDGE_STATE_DIR: sidecarCaseDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      argv: ['--exit-on-stdin-close'],
      stdin: stdinCase,
      stderr: stderrCase,
      platform: 'linux',
      livenessIntervalMs: 0,
    });
    let liveLinux = [];
    for (let i = 0; i < 60; i++) {
      liveLinux = await getAntigravityHosts({ stateDir: sidecarCaseDir });
      if (liveLinux.length === 1) break;
      await delay(25);
    }
    assert.equal(liveLinux.length, 1, 'sidecar with platform:linux must ignore lowercase node_debug');
    stdinCase.end();
    assert.equal(await sidecarCaseDone, 0);
  }

  // 6. C1 P2-5: Post-listen server.on('error', () => {}) swallows EMFILE/ENFILE accept errors without crashing.
  {
    const dirErr = path.join(fixture.root, 'r10-post-listen-err');
    let capturedServer = null;
    const origCreateServer = https.createServer;
    t.mock.method(https, 'createServer', (...args) => {
      capturedServer = origCreateServer.apply(https, args);
      return capturedServer;
    });
    let hostErr;
    try {
      hostErr = await startAntigravityHostServer({ stateDir: dirErr, lsAddress, csrfToken, env: {} });
    } finally {
      t.mock.restoreAll();
    }
    t.after(() => hostErr.close());
    assert.ok(capturedServer);
    assert.ok(capturedServer.listenerCount('error') >= 1, 'listening host server must retain an error listener');
    assert.doesNotThrow(() => {
      capturedServer.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    }, 'post-listen EMFILE error event must not crash the host process');
  }

  // 7. C1 P2-6: Invalid direct ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN maps to hostState: invalid_config
  //    and doctor() produces facts-only check.detail + specific loopback/token next_action!
  {
    const repairVerbRe = /\b(?:unset|disable|restart|relaunch|stop|start|install|update|check|retry|run|enable|set|verify)\b/i;
    for (const badEnv of [
      { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:12345', ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      { ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'bad token with space' },
    ]) {
      const probeBad = await probeAntigravityHost({
        stateDir: path.join(fixture.root, 'r10-bad-config'),
        env: badEnv,
        binary: { command: process.execPath, prefixArgs: [] },
      });
      assert.equal(probeBad.reachable, false);
      assert.equal(probeBad.mode, 'direct');
      assert.equal(probeBad.reason, 'invalid_argument');
      assert.equal(probeBad.hostState, 'invalid_config');
      assert.doesNotMatch(probeBad.detail, repairVerbRe, `invalid_config probe.detail must be facts-only: ${probeBad.detail}`);

      const doc = await antigravityProvider.doctor(
        { signal: undefined },
        { stateDir: path.join(fixture.root, 'r10-bad-config'), env: badEnv, platform: process.platform },
        { who: { kind: 'antigravity', conversationId: 'conv-r10-doc' } },
      );
      const hostCheck = doc.checks.find(c => c.name === 'antigravity_host');
      assert.equal(hostCheck?.status, 'fail');
      assert.equal(hostCheck?.reason, 'invalid_argument');
      assert.doesNotMatch(hostCheck?.detail ?? '', repairVerbRe, `invalid_config check.detail must be facts-only: ${hostCheck?.detail}`);
      assert.equal(doc.diagnosis?.reason, 'invalid_argument');
      assert.match(doc.diagnosis?.next_action ?? '', /ANTIGRAVITY_LS_ADDRESS.*loopback.*host:port/i);
      assert.match(doc.diagnosis?.next_action ?? '', /ANTIGRAVITY_CSRF_TOKEN/);
    }
  }
});

test('R11 C1 P1-1 / P2-1 / P2-2 & C2 P2-2: concurrent /health probing, min-2 retry floors, platform forwarding, and direct-LS route_unverified fallback', async t => {
  const fixture = await nativeFixture(t);

  async function createMockPskHost(tRef, { lsKey, publishedAt, callerRoles = true, handler }) {
    const generation = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const psk = Buffer.from(token, 'hex');
    const sockets = new Set();
    const server = https.createServer({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      pskCallback: (_sock, id) => (id === generation ? psk : null),
    }, (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        handler(req, res, body);
      });
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    tRef.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    return {
      record: {
        schemaVersion: 1,
        pid: process.pid,
        port: server.address().port,
        generation,
        token,
        publishedAt,
        lsKey,
        ...(callerRoles ? { callerRoles: true } : {}),
      },
      server,
    };
  }

  function writeHostRegistry(stateDir, records) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const [primary, ...hosts] = records;
    fs.writeFileSync(path.join(stateDir, 'antigravity-host.json'), JSON.stringify({ ...primary, hosts }));
  }

  // 1. C1 P1-1: Concurrent /health probing in probeAntigravityHost & findLiveAntigravityHostForLs.
  {
    const baseTs = Date.now();
    const sharedLsKey = computeLsKey('127.0.0.1:48101', 'csrf-r11-lskey');

    // 1a. Two hung hosts precede a healthy host -> concurrent probe succeeds inside 10s doctor budget (~6.5s, NOT 13s)!
    const dirHung = path.join(fixture.root, 'r11-concurrent-hung');
    const hung0 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48102', 'csrf-h0'),
      publishedAt: baseTs + 3000,
      handler: () => { /* intentionally hung */ },
    });
    const hung1 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48103', 'csrf-h1'),
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const healthy2 = await createMockPskHost(t, {
      lsKey: sharedLsKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, binaryAvailable: true, version: '2.9.1' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirHung, [hung0.record, hung1.record, healthy2.record]);

    const doctorCall = startCall({ deadlineMs: 10_000 });
    const t0 = performance.now();
    let probeHung;
    try {
      probeHung = await probeAntigravityHost({ stateDir: dirHung, env: {}, signal: doctorCall.signal });
    } finally {
      doctorCall.dispose();
    }
    const elapsedHung = performance.now() - t0;
    assert.equal(probeHung.reachable, true, 'concurrent /health probe must succeed despite two preceding hung hosts');
    assert.equal(probeHung.mode, 'host');
    assert.equal(probeHung.hostVersion, '2.9.1');
    assert.equal(probeHung.binaryAvailable, true);
    assert.ok(elapsedHung < 9_500, `expected single concurrent timeout window (<9.5s), got ${Math.round(elapsedHung)}ms`);

    // 1b. Priority order + early abort: newest host (60ms, v2.9.2) beats faster older host (5ms, v2.9.0)
    //     and aborts trailing hung host immediately (total < 1.5s, NOT 6.5s)!
    const dirPriority = path.join(fixture.root, 'r11-concurrent-priority');
    const prio0 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48104', 'csrf-p0'),
      publishedAt: baseTs + 3000,
      handler: (_req, res) => {
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, binaryAvailable: true, version: '2.9.2' });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
          res.end(payload);
        }, 60).unref();
      },
    });
    const prio1 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48105', 'csrf-p1'),
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, binaryAvailable: false, version: '2.9.0' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const prio2Hung = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48106', 'csrf-p2'),
      publishedAt: baseTs + 1000,
      handler: () => { /* intentionally hung */ },
    });
    writeHostRegistry(dirPriority, [prio0.record, prio1.record, prio2Hung.record]);

    const tPrio = performance.now();
    const probePrio = await probeAntigravityHost({ stateDir: dirPriority, env: {} });
    const elapsedPrio = performance.now() - tPrio;
    assert.equal(probePrio.reachable, true);
    assert.equal(probePrio.hostVersion, '2.9.2', 'newest publishedAt host must win over faster older host');
    assert.equal(probePrio.binaryAvailable, true);
    assert.ok(elapsedPrio < 1_500, `early abort must cancel trailing hung host (<1.5s), got ${Math.round(elapsedPrio)}ms`);

    // 1c. Fallback health priority order: newest unhealthy host (60ms, access_denied) beats faster older unhealthy host (5ms, route_unavailable).
    const dirFallback = path.join(fixture.root, 'r11-concurrent-fallback');
    const fb0 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48107', 'csrf-fb0'),
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: false, lsReason: 'access_denied', binaryAvailable: false });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
          res.end(payload);
        }, 60).unref();
      },
    });
    const fb1 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48108', 'csrf-fb1'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: false, lsReason: 'route_unavailable', binaryAvailable: true });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirFallback, [fb0.record, fb1.record]);
    const probeFb = await probeAntigravityHost({ stateDir: dirFallback, env: {} });
    assert.equal(probeFb.reachable, false);
    assert.equal(probeFb.hostState, 'access_denied');
    assert.equal(probeFb.reason, 'access_denied');
    assert.equal(probeFb.binaryAvailable, false);

    // 1d. Direct fallback to otherSurfaceHostGroups also probes concurrently and early-aborts trailing hung hosts.
    const deadServer = http.createServer();
    await new Promise(resolve => deadServer.listen(0, '127.0.0.1', resolve));
    const deadPort = deadServer.address().port;
    await new Promise(resolve => deadServer.close(resolve));
    const tDirectFb = performance.now();
    const probeDirectFb = await probeAntigravityHost({
      stateDir: dirPriority,
      env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${deadPort}`, ANTIGRAVITY_CSRF_TOKEN: 'csrf-dead-direct' },
      binary: { command: process.execPath, prefixArgs: [] },
    });
    const elapsedDirectFb = performance.now() - tDirectFb;
    assert.equal(probeDirectFb.reachable, true);
    assert.equal(probeDirectFb.mode, 'host');
    assert.equal(probeDirectFb.hostVersion, '2.9.2');
    assert.ok(elapsedDirectFb < 2_000, `direct fallback concurrent probe must early-abort trailing hung host, got ${Math.round(elapsedDirectFb)}ms`);

    // 1e. findLiveAntigravityHostForLs probes same-lsKey hosts concurrently (single timeout window, priority order, early abort).
    const dirFind = path.join(fixture.root, 'r11-find-live');
    const findAddr = '127.0.0.1:48120';
    const findCsrf = 'csrf-r11-find';
    const findKey = computeLsKey(findAddr, findCsrf);
    const fh0 = await createMockPskHost(t, { lsKey: findKey, publishedAt: baseTs + 3000, handler: () => {} });
    const fh1 = await createMockPskHost(t, { lsKey: findKey, publishedAt: baseTs + 2000, handler: () => {} });
    const fh2 = await createMockPskHost(t, {
      lsKey: findKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, version: '2.8.0' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirFind, [fh0.record, fh1.record, fh2.record]);
    const tFind = performance.now();
    const foundLive = await findLiveAntigravityHostForLs({
      stateDir: dirFind,
      lsAddress: findAddr,
      csrfToken: findCsrf,
      timeoutMs: 350,
    });
    const elapsedFind = performance.now() - tFind;
    assert.equal(foundLive?.generation, fh2.record.generation);
    assert.equal(foundLive?.version, '2.8.0');
    assert.ok(elapsedFind < 650, `findLiveAntigravityHostForLs must run in one timeout window (<650ms), got ${Math.round(elapsedFind)}ms`);

    // findLiveAntigravityHostForLs priority order + early abort.
    const dirFindPrio = path.join(fixture.root, 'r11-find-prio');
    const fp0 = await createMockPskHost(t, {
      lsKey: findKey,
      publishedAt: baseTs + 3000,
      handler: (_req, res) => {
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, version: '2.8.2' });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
          res.end(payload);
        }, 50).unref();
      },
    });
    const fp1 = await createMockPskHost(t, {
      lsKey: findKey,
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, version: '2.8.1' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const fp2Hung = await createMockPskHost(t, { lsKey: findKey, publishedAt: baseTs + 1000, handler: () => {} });
    writeHostRegistry(dirFindPrio, [fp0.record, fp1.record, fp2Hung.record]);
    const tFindPrio = performance.now();
    const foundPrio = await findLiveAntigravityHostForLs({
      stateDir: dirFindPrio,
      lsAddress: findAddr,
      csrfToken: findCsrf,
      timeoutMs: 3_000,
    });
    const elapsedFindPrio = performance.now() - tFindPrio;
    assert.equal(foundPrio?.generation, fp0.record.generation);
    assert.equal(foundPrio?.version, '2.8.2');
    assert.ok(elapsedFindPrio < 1_000, `findLiveAntigravityHostForLs must early-abort trailing hung host, got ${Math.round(elapsedFindPrio)}ms`);
  }

  // 2. C2 P2-2: Min-2 retry floor on readRawHosts (async + sync), unlinkWithSharingRetry, and claimAntigravityHostLsExitedOnce.
  {
    const dirRetry = path.join(fixture.root, 'r11-retry-floor');
    const hostRecord = {
      schemaVersion: 1,
      pid: process.pid,
      port: 65111,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt: Date.now(),
      lsKey: computeLsKey('127.0.0.1:65112', 'csrf-r11-retry'),
      callerRoles: true,
    };
    writeHostRegistry(dirRetry, [hostRecord]);
    const hostFile = path.join(dirRetry, 'antigravity-host.json');

    // 2a. Async readRawHosts (with signal) enforces min-2 retry floor even when clock exceeds 1000ms budget.
    {
      const origLstat = fs.lstatSync;
      let bigintStats = 0;
      let perfTicks = 0;
      t.mock.method(fs, 'lstatSync', (target, opts) => {
        const stat = origLstat(target, opts);
        if (path.resolve(String(target)) === path.resolve(hostFile) && opts?.bigint) {
          bigintStats++;
          if (bigintStats === 2 || bigintStats === 4) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeNs: stat.mtimeNs + 1n });
          }
        }
        return stat;
      });
      t.mock.method(performance, 'now', () => {
        perfTicks++;
        return perfTicks === 1 ? 1000 : 1000 + 5000;
      });
      try {
        const ac = new AbortController();
        const live = await getAntigravityHosts({ stateDir: dirRetry, signal: ac.signal });
        assert.equal(live.length, 1);
        assert.equal(live[0].generation, hostRecord.generation);
        assert.equal(bigintStats, 6, 'async readRawHosts must retry twice under min-2 floor despite expired clock');
      } finally {
        t.mock.restoreAll();
      }
    }

    // 2b. Sync readRawHosts (without signal) enforces min-2 retry floor for HOST_CHANGED and Windows sharing errors.
    {
      const origLstat = fs.lstatSync;
      let bigintStats = 0;
      let perfTicks = 0;
      t.mock.method(fs, 'lstatSync', (target, opts) => {
        const stat = origLstat(target, opts);
        if (path.resolve(String(target)) === path.resolve(hostFile) && opts?.bigint) {
          bigintStats++;
          if (bigintStats === 2 || bigintStats === 4) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeNs: stat.mtimeNs + 1n });
          }
        }
        return stat;
      });
      t.mock.method(performance, 'now', () => {
        perfTicks++;
        return perfTicks === 1 ? 1000 : 1000 + 5000;
      });
      try {
        const reg = inspectAntigravityHostRegistrySync({ stateDir: dirRetry });
        assert.equal(reg.live.length, 1);
        assert.equal(bigintStats, 6, 'sync readRawHosts must retry HOST_CHANGED twice under min-2 floor');
      } finally {
        t.mock.restoreAll();
      }
    }

    if (process.platform === 'win32') {
      // Sync readRawHosts Windows sharing error floor.
      const origOpen = fs.openSync;
      let openBusy = 0;
      let fakeClock = 1000;
      t.mock.method(performance, 'now', () => fakeClock);
      t.mock.method(fs, 'openSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(hostFile) && openBusy < 2) {
          openBusy++;
          fakeClock += 5000;
          throw Object.assign(new Error('sharing'), { code: 'EBUSY' });
        }
        return origOpen(target, ...rest);
      });
      try {
        const reg = inspectAntigravityHostRegistrySync({ stateDir: dirRetry });
        assert.equal(reg.live.length, 1);
        assert.equal(openBusy, 2, 'sync readRawHosts must retry Windows sharing errors twice under min-2 floor');
      } finally {
        t.mock.restoreAll();
      }

      // unlinkWithSharingRetry (via clearAntigravityHostLsExited) + claimAntigravityHostLsExitedOnce floor.
      const callersDir = path.join(dirRetry, 'antigravity-callers');
      fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
      const markerFile = path.join(callersDir, 'ls-exited.json');
      const markerPayload = `${JSON.stringify({ schemaVersion: 1, exitedAt: Date.now(), reason: 'ls_unreachable' })}\n`;

      fs.writeFileSync(markerFile, markerPayload);
      const origUnlink = fs.unlinkSync;
      let unlinkBusy = 0;
      fakeClock = 1000;
      t.mock.method(performance, 'now', () => fakeClock);
      t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(markerFile) && unlinkBusy < 2) {
          unlinkBusy++;
          fakeClock += 5000;
          throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        }
        return origUnlink(target, ...rest);
      });
      try {
        clearAntigravityHostLsExited(dirRetry);
        assert.equal(unlinkBusy, 2, 'unlinkWithSharingRetry must enforce min-2 retry floor');
        assert.equal(fs.existsSync(markerFile), false);
      } finally {
        t.mock.restoreAll();
      }

      fs.writeFileSync(markerFile, markerPayload);
      const origRename = fs.renameSync;
      let renameBusy = 0;
      fakeClock = 1000;
      t.mock.method(performance, 'now', () => fakeClock);
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (path.resolve(String(from)) === path.resolve(markerFile) && renameBusy < 2) {
          renameBusy++;
          fakeClock += 5000;
          throw Object.assign(new Error('locked'), { code: 'EPERM' });
        }
        return origRename(from, to);
      });
      try {
        assert.equal(claimAntigravityHostLsExitedOnce({ stateDir: dirRetry }), true);
        assert.equal(renameBusy, 2, 'claimAntigravityHostLsExitedOnce must enforce min-2 retry floor');
      } finally {
        t.mock.restoreAll();
      }
    }
  }

  // 3. C1 P2-1 (host.mjs side): platform forwarded to resolveAntigravityExecutable, listAntigravityConversationsDirect, and sendAntigravityMessageDirect.
  {
    const dirPlat = path.join(fixture.root, 'r11-platform-empty');
    fs.mkdirSync(dirPlat, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      const fakeBin = path.join(fixture.root, 'r11-fake-agy.exe');
      fs.writeFileSync(fakeBin, '');
      const envLowerBin = {
        multi_agent_bridge_antigravity_bin: fakeBin,
        PATH: '',
        LOCALAPPDATA: '',
        USERPROFILE: '',
        HOME: '',
      };
      const winProbe = await probeAntigravityHost({ stateDir: dirPlat, env: envLowerBin, platform: 'win32' });
      assert.equal(winProbe.binaryAvailable, true, 'probeAntigravityHost(platform:win32) must resolve lowercase multi_agent_bridge_antigravity_bin');
      const linuxProbe = await probeAntigravityHost({ stateDir: dirPlat, env: envLowerBin, platform: 'linux' });
      assert.equal(linuxProbe.binaryAvailable, false, 'probeAntigravityHost(platform:linux) must ignore lowercase win32 bin env');

      // listAntigravityConversations forwards platform to listAntigravityConversationsDirect (lowercase antigravity_app_data_dir on win32).
      const appData = path.join(fixture.root, 'r11-plat-appdata');
      const convDir = path.join(appData, 'conversations');
      fs.mkdirSync(convDir, { recursive: true });
      const diskIds = [];
      for (let i = 1; i <= 35; i++) {
        const id = `98000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        diskIds.push(id);
        fs.writeFileSync(path.join(convDir, `${id}.db`), '');
      }
      const platCsrf = 'csrf-r11-plat-list';
      let listRpcCalls = 0;
      const platLs = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (req.url === '/product.v1.ConversationService/ListConversations') {
            listRpcCalls++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ conversations: [] }));
            return;
          }
          if (req.url === '/product.v1.ConversationService/GetConversation') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              conversation: {
                conversationId: body.conversationId,
                annotations: { title: `Disk ${body.conversationId.slice(-2)}`, archived: false },
                state: { runState: 'RUN_STATE_IDLE' },
              },
            }));
            return;
          }
          if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'unimplemented' }));
            return;
          }
          res.writeHead(404);
          res.end('{}');
        });
      });
      await new Promise(resolve => platLs.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise(resolve => platLs.close(resolve)));
      const platAddr = `127.0.0.1:${platLs.address().port}`;
      const listedWin = await listAntigravityConversations({
        env: {
          antigravity_ls_address: platAddr,
          antigravity_csrf_token: platCsrf,
          antigravity_app_data_dir: appData,
        },
        limit: 5,
        platform: 'win32',
      });
      assert.equal(listRpcCalls, 0, 'platform:win32 forwarded to listAntigravityConversationsDirect must trigger Rule A via lowercase antigravity_app_data_dir');
      assert.equal(listedWin.conversations.length, 5);

      // On platform: 'linux', lowercase antigravity_app_data_dir is ignored (Rule B calls ListConversations).
      const listedLinux = await listAntigravityConversations({
        env: {
          ANTIGRAVITY_LS_ADDRESS: platAddr,
          ANTIGRAVITY_CSRF_TOKEN: `${platCsrf}-linux`,
          antigravity_app_data_dir: appData,
        },
        limit: 5,
        platform: 'linux',
      });
      assert.equal(listRpcCalls, 1, 'platform:linux forwarded to listAntigravityConversationsDirect must ignore lowercase antigravity_app_data_dir');
      assert.equal(listedLinux.conversations.length, 0);

      // sendToAntigravity forwards platform to sendAntigravityMessageDirect (abort uses POSIX child.kill synchronously on linux).
      const sendAc = new AbortController();
      let syncKillCalled = false;
      const sendPromise = sendToAntigravity({
        env: { ANTIGRAVITY_LS_ADDRESS: platAddr, ANTIGRAVITY_CSRF_TOKEN: platCsrf },
        conversationId: diskIds[0],
        text: 'hello platform forward',
        binary: { command: process.execPath, prefixArgs: [] },
        signal: sendAc.signal,
        platform: 'linux',
        execFileImpl: (_cmd, _args, _opts, _cb) => {
          const fakeChild = {
            pid: 999_999,
            exitCode: null,
            signalCode: null,
            kill() {
              syncKillCalled = true;
              this.exitCode = 1;
            },
            once() {},
          };
          setImmediate(() => sendAc.abort(new Error('cancel-platform-test')));
          return fakeChild;
        },
      });
      await assert.rejects(sendPromise, err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true);
      assert.equal(syncKillCalled, true, 'sendToAntigravity must forward platform:linux to sendAntigravityMessageDirect');
    }
  }

  // 4. C1 P2-2: resolveWithDirectLs falls back on direct route_unverified (excluding ANTIGRAVITY_NON_LOOPBACK)
  //    and keeps directError (route_unverified) ahead of Surface 2's target_unavailable!
  {
    const dirDirectFallback = path.join(fixture.root, 'r11-direct-unverified');
    const csrf1 = 'csrf-r11-s1';
    const csrf2 = 'csrf-r11-s2';

    // Surface 1 direct LS always times out (HTTP 408 deadline_exceeded -> route_unverified).
    const ls1 = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(408, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'deadline_exceeded' }));
      });
    });
    await new Promise(resolve => ls1.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls1.close(resolve)));
    const ls1Addr = `127.0.0.1:${ls1.address().port}`;

    // Surface 2 registered host owns 'conv-s2-only' and returns not_found for everything else.
    const ls2 = await mockLsServer(t, {
      csrfToken: csrf2,
      conversations: new Map([
        ['conv-s2-only', { conversationId: 'conv-s2-only', annotations: { title: 'Surface 2 Conv', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
      ]),
    });
    const host2 = await startAntigravityHostServer({
      stateDir: dirDirectFallback,
      lsAddress: ls2.lsAddress,
      csrfToken: csrf2,
      env: {},
    });
    t.after(() => host2.close());

    const directEnv = { ANTIGRAVITY_LS_ADDRESS: ls1Addr, ANTIGRAVITY_CSRF_TOKEN: csrf1 };

    // 4a. Direct LS route_unverified falls back to Surface 2 and resolves conv-s2-only!
    const foundS2 = await resolveAntigravityTarget({
      stateDir: dirDirectFallback,
      env: directEnv,
      conversationId: 'conv-s2-only',
    });
    assert.equal(foundS2.target.conversation_id, 'conv-s2-only');
    assert.equal(foundS2.host?.generation, host2.generation);

    // 4b. Direct LS route_unverified + Surface 2 not_found must throw route_unverified (NEVER false target_unavailable)!
    await assert.rejects(
      resolveAntigravityTarget({
        stateDir: dirDirectFallback,
        env: directEnv,
        conversationId: 'conv-maybe-on-s1',
      }),
      err => err?.reason === 'route_unverified',
      'direct-LS timeout must not be downgraded to target_unavailable when Surface 2 does not own the conversation',
    );

    // 4c. ANTIGRAVITY_NON_LOOPBACK must NOT fall back to Surface 2 even when Surface 2 owns conv-s2-only!
    const origLookup = dns.lookup;
    t.mock.method(dns, 'lookup', (hostname, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      if (String(hostname).toLowerCase() === 'localhost') {
        if (options && typeof options === 'object' && options.all) {
          return process.nextTick(() => cb(null, [{ address: '93.184.216.34', family: 4 }]));
        }
        return process.nextTick(() => cb(null, '93.184.216.34', 4));
      }
      return origLookup(hostname, options, callback);
    });
    try {
      await assert.rejects(
        resolveAntigravityTarget({
          stateDir: dirDirectFallback,
          env: { ANTIGRAVITY_LS_ADDRESS: `localhost:${ls1.address().port}`, ANTIGRAVITY_CSRF_TOKEN: csrf1 },
          conversationId: 'conv-s2-only',
        }),
        err => err?.reason === 'route_unverified' && err?.code === 'ANTIGRAVITY_NON_LOOPBACK',
        'ANTIGRAVITY_NON_LOOPBACK must fail closed without falling back to otherSurfaceHostGroups',
      );
    } finally {
      t.mock.restoreAll();
    }
  }
});

test('R12 C1 P1-1 / P2-1 / P2-2 / P2-3 / P2-4: per-group list headroom, binding BRIDGE_DEADLINE, probe fallback + error priority, non-loopback isolation, and platform forwarding', async t => {
  const fixture = await nativeFixture(t);

  async function createMockPskHost(tRef, { lsKey, publishedAt, callerRoles = true, handler }) {
    const generation = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const psk = Buffer.from(token, 'hex');
    const sockets = new Set();
    const server = https.createServer({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      pskCallback: (_sock, id) => (id === generation ? psk : null),
    }, (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        handler(req, res, body);
      });
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    tRef.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    return {
      record: {
        schemaVersion: 1,
        pid: process.pid,
        port: server.address().port,
        generation,
        token,
        publishedAt,
        lsKey,
        ...(callerRoles ? { callerRoles: true } : {}),
      },
      server,
    };
  }

  function writeHostRegistry(stateDir, records) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const [primary, ...hosts] = records;
    fs.writeFileSync(path.join(stateDir, 'antigravity-host.json'), JSON.stringify({ ...primary, hosts }));
  }

  async function closedLoopbackPort() {
    const srv = http.createServer();
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    await new Promise(resolve => srv.close(resolve));
    return port;
  }

  const baseTs = Date.now();

  // 1. C1 P1-1: listFromHostGroups per-group headroom + requestAntigravityHost binding BRIDGE_DEADLINE.
  {
    // 1a. Hung sibling group times out locally with 250ms headroom so healthy surface's conversations still return!
    const dirHeadroom = path.join(fixture.root, 'r12-list-headroom');
    const hungGroupHost = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48201', 'csrf-r12-hung'),
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const healthyGroupHost = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48202', 'csrf-r12-ok'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({
          ok: true,
          result: {
            conversations: [
              { conversation_id: 'conv-r12-healthy', title: 'Healthy Surface', status: 'idle', updated_at: '2026-12-28T10:00:00Z' },
            ],
            warnings: [],
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirHeadroom, [hungGroupHost.record, healthyGroupHost.record]);

    const callHeadroom = startCall({ deadlineMs: 1_100 });
    const t0 = performance.now();
    let listed;
    try {
      listed = await listAntigravityConversations({ stateDir: dirHeadroom, env: {}, limit: 20, signal: callHeadroom.signal });
    } finally {
      callHeadroom.dispose();
    }
    const elapsed = performance.now() - t0;
    assert.equal(callHeadroom.signal.aborted, false, 'listFromHostGroups must complete before outer deadline fires');
    assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['conv-r12-healthy']);
    assert.ok(listed.warnings.some(w => /did not answer/i.test(w)), 'must warn that sibling host did not answer');
    assert.ok(listed.issues?.some(i => i.source === 'antigravity' && i.reason === 'route_unverified'));
    assert.ok(elapsed >= 700 && elapsed < 1_080, `expected ~850ms headroom timeout (<1080ms), got ${Math.round(elapsed)}ms`);

    // 1b. Same-lsKey group failover within bounded groupDeadline: hung newest host times out in its share so backup host answers!
    const dirSameGroup = path.join(fixture.root, 'r12-list-same-group');
    const sharedKey = computeLsKey('127.0.0.1:48203', 'csrf-r12-shared');
    const groupHung0 = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const groupBackup1 = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({
          ok: true,
          result: {
            conversations: [
              { conversation_id: 'conv-r12-backup', title: 'Backup Same LS', status: 'idle', updated_at: '2026-12-28T10:05:00Z' },
            ],
            warnings: [],
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirSameGroup, [groupHung0.record, groupBackup1.record]);
    const callSameGroup = startCall({ deadlineMs: 1_300 });
    let listedBackup;
    try {
      listedBackup = await listAntigravityConversations({ stateDir: dirSameGroup, env: {}, limit: 20, signal: callSameGroup.signal });
    } finally {
      callSameGroup.dispose();
    }
    assert.equal(callSameGroup.signal.aborted, false);
    assert.deepEqual(listedBackup.conversations.map(c => c.conversation_id), ['conv-r12-backup']);
    assert.deepEqual(listedBackup.warnings, []);

    // 1c. Tight outer deadline (rem <= 500): BRIDGE_DEADLINE binds and must NOT be beaten by a truncated local route_unverified timer!
    const dirTight = path.join(fixture.root, 'r12-list-tight-deadline');
    const tightHung = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48204', 'csrf-r12-tight'),
      publishedAt: baseTs + 1000,
      handler: () => { /* intentionally hung */ },
    });
    writeHostRegistry(dirTight, [tightHung.record]);

    const callTightList = startCall({ deadlineMs: 300 });
    try {
      await assert.rejects(
        listAntigravityConversations({ stateDir: dirTight, env: {}, limit: 20, signal: callTightList.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'tight outer deadline (<=500ms) must reject with BRIDGE_DEADLINE, not local route_unverified',
      );
    } finally {
      callTightList.dispose();
    }

    // 1d. requestAntigravityHost via getAntigravityConversation with binding outer deadline also preserves BRIDGE_DEADLINE!
    const callTightGet = startCall({ deadlineMs: 250 });
    try {
      await assert.rejects(
        getAntigravityConversation({ stateDir: dirTight, env: {}, conversationId: 'conv-any', signal: callTightGet.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'binding outer deadline on requestAntigravityHost must produce BRIDGE_DEADLINE, not route_unverified',
      );
    } finally {
      callTightGet.dispose();
    }
  }

  // 2. C1 P2-1 & C1 P2-2: direct route_unverified fallback in probeAntigravityHost (bounded + skipped when <250ms)
  //    and ANTIGRAVITY_NON_LOOPBACK excluded from fallback in BOTH probeAntigravityHost and listFromHostGroups!
  {
    const dirProbeFb = path.join(fixture.root, 'r12-probe-fallback');
    const csrfDirect = 'csrf-r12-direct';
    const ls408 = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(408, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'deadline_exceeded' }));
      });
    });
    await new Promise(resolve => ls408.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls408.close(resolve)));
    const ls408Addr = `127.0.0.1:${ls408.address().port}`;

    const healthySibling = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48210', 'csrf-r12-sib'),
      publishedAt: baseTs + 2000,
      handler: (req, res) => {
        const payload = req.url === '/health'
          ? JSON.stringify({ ok: true, callerRoles: true, lsReachable: true, binaryAvailable: true, version: '2.9.5' })
          : JSON.stringify({
              ok: true,
              result: {
                conversations: [{ conversation_id: 'conv-r12-sibling', title: 'Sibling', status: 'idle', updated_at: '2026-12-28T11:00:00Z' }],
                warnings: [],
              },
            });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirProbeFb, [healthySibling.record]);

    // 2a. probeAntigravityHost falls back to healthy sibling host on direct route_unverified (HTTP 408).
    const probeFallbackOk = await probeAntigravityHost({
      stateDir: dirProbeFb,
      env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
      binary: { command: process.execPath, prefixArgs: [] },
    });
    assert.equal(probeFallbackOk.reachable, true);
    assert.equal(probeFallbackOk.mode, 'host');
    assert.equal(probeFallbackOk.hostVersion, '2.9.5');

    // Regular direct route_unverified in listAntigravityConversations still falls back to sibling host with warning.
    const listFallbackOk = await listAntigravityConversations({
      stateDir: dirProbeFb,
      env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
    });
    assert.deepEqual(listFallbackOk.conversations.map(c => c.conversation_id), ['conv-r12-sibling']);
    assert.ok(listFallbackOk.warnings.some(w => /used registered Antigravity host/i.test(w)));

    // 2b. ANTIGRAVITY_NON_LOOPBACK must NOT fall back in probeAntigravityHost OR listFromHostGroups!
    const origLookup = dns.lookup;
    t.mock.method(dns, 'lookup', (hostname, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      if (String(hostname).toLowerCase() === 'localhost') {
        if (options && typeof options === 'object' && options.all) {
          return process.nextTick(() => cb(null, [{ address: '93.184.216.34', family: 4 }]));
        }
        return process.nextTick(() => cb(null, '93.184.216.34', 4));
      }
      return origLookup(hostname, options, callback);
    });
    try {
      const probeNonLoop = await probeAntigravityHost({
        stateDir: dirProbeFb,
        env: { ANTIGRAVITY_LS_ADDRESS: `localhost:${ls408.address().port}`, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
        binary: { command: process.execPath, prefixArgs: [] },
      });
      assert.equal(probeNonLoop.reachable, false);
      assert.equal(probeNonLoop.mode, 'direct');
      assert.equal(probeNonLoop.hostState, 'non_loopback');
      assert.equal(probeNonLoop.reason, 'route_unverified');

      await assert.rejects(
        listAntigravityConversations({
          stateDir: dirProbeFb,
          env: { ANTIGRAVITY_LS_ADDRESS: `localhost:${ls408.address().port}`, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
        }),
        err => err?.reason === 'route_unverified' && err?.code === 'ANTIGRAVITY_NON_LOOPBACK',
        'listFromHostGroups must surface ANTIGRAVITY_NON_LOOPBACK directly instead of falling back to registered hosts',
      );
    } finally {
      t.mock.restoreAll();
    }

    // 2c. Bounded fallbackTimeoutMs = Math.min(6500, Math.floor(rem - 500)) & skip when < 250ms.
    const dirBoundedFb = path.join(fixture.root, 'r12-probe-bounded-fb');
    let hungSiblingHits = 0;
    const hungSibling = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48211', 'csrf-r12-hung-sib'),
      publishedAt: baseTs + 2000,
      handler: () => { hungSiblingHits++; /* intentionally hung */ },
    });
    writeHostRegistry(dirBoundedFb, [hungSibling.record]);

    // With rem=1200ms -> fallbackTimeoutMs ~= 700ms: hung sibling times out BEFORE outer deadline, returning direct timeout cleanly!
    const callBounded = startCall({ deadlineMs: 1_200 });
    const tBounded = performance.now();
    let probeBounded;
    try {
      probeBounded = await probeAntigravityHost({
        stateDir: dirBoundedFb,
        env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
        binary: { command: process.execPath, prefixArgs: [] },
        signal: callBounded.signal,
      });
    } finally {
      callBounded.dispose();
    }
    const elapsedBounded = performance.now() - tBounded;
    assert.equal(callBounded.signal.aborted, false, 'bounded fallback must return before outer deadline');
    assert.equal(hungSiblingHits, 1);
    assert.equal(probeBounded.reachable, false);
    assert.equal(probeBounded.mode, 'direct');
    assert.equal(probeBounded.hostState, 'timeout');
    assert.equal(probeBounded.reason, 'route_unverified');
    assert.ok(elapsedBounded < 1_150, `bounded fallback must leave ~500ms headroom, took ${Math.round(elapsedBounded)}ms`);

    // With rem=650ms -> fallbackTimeoutMs = Math.floor(650 - 500) = 150 < 250: skip fallback completely (0 sibling hits)!
    hungSiblingHits = 0;
    const callSkip = startCall({ deadlineMs: 650 });
    let probeSkipped;
    try {
      probeSkipped = await probeAntigravityHost({
        stateDir: dirBoundedFb,
        env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: csrfDirect },
        binary: { command: process.execPath, prefixArgs: [] },
        signal: callSkip.signal,
      });
    } finally {
      callSkip.dispose();
    }
    assert.equal(callSkip.signal.aborted, false);
    assert.equal(hungSiblingHits, 0, 'fallback probe must be skipped cleanly when fallbackTimeoutMs < 250');
    assert.equal(probeSkipped.reachable, false);
    assert.equal(probeSkipped.mode, 'direct');
    assert.equal(probeSkipped.hostState, 'timeout');
    assert.equal(probeSkipped.reason, 'route_unverified');
  }

  // 3. C1 P2-3: probeHostsConcurrently prefers non-route_unavailable errors over route_unavailable,
  //    preserving newest-first priority within the same tier!
  {
    const deadPort = await closedLoopbackPort();
    const deadRecord = (publishedAt, lsPort) => ({
      schemaVersion: 1,
      pid: process.pid,
      port: deadPort,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt,
      lsKey: computeLsKey(`127.0.0.1:${lsPort}`, `csrf-dead-${lsPort}`),
      callerRoles: true,
    });

    // 3a. Newer route_unverified (HTTP 408) beats older route_unavailable (closed port).
    const dirErr1 = path.join(fixture.root, 'r12-err-prio-1');
    const host408 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48220', 'csrf-408'),
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        res.writeHead(408, { 'Content-Type': 'text/plain' });
        res.end('timeout');
      },
    });
    writeHostRegistry(dirErr1, [host408.record, deadRecord(baseTs + 1000, 48221)]);
    const probeErr1 = await probeAntigravityHost({ stateDir: dirErr1, env: {} });
    assert.equal(probeErr1.reachable, false);
    assert.equal(probeErr1.hostState, 'timeout');
    assert.equal(probeErr1.reason, 'route_unverified');

    // 3b. Newer route_unavailable (closed port) yields to older non-route_unavailable (access_denied 403).
    const dirErr2 = path.join(fixture.root, 'r12-err-prio-2');
    const host403 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48222', 'csrf-403'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: false, reason: 'access_denied', message: 'Invalid bridge host generation.', deliveryUnknown: false });
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirErr2, [deadRecord(baseTs + 2000, 48223), host403.record]);
    const probeErr2 = await probeAntigravityHost({ stateDir: dirErr2, env: {} });
    assert.equal(probeErr2.reachable, false);
    assert.equal(probeErr2.hostState, 'access_denied');
    assert.equal(probeErr2.reason, 'access_denied');

    // 3c. Same tier (both non-route_unavailable): newest-first priority keeps newer protocol_incompatible over older access_denied!
    const dirErr3 = path.join(fixture.root, 'r12-err-prio-3');
    const hostProto = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48224', 'csrf-proto'),
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>invalid</html>');
      },
    });
    const hostDeniedOld = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48225', 'csrf-403-old'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: false, reason: 'access_denied', message: 'Denied.', deliveryUnknown: false });
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirErr3, [hostProto.record, hostDeniedOld.record]);
    const probeErr3 = await probeAntigravityHost({ stateDir: dirErr3, env: {} });
    assert.equal(probeErr3.reachable, false);
    assert.equal(probeErr3.hostState, 'protocol_incompatible');
    assert.equal(probeErr3.reason, 'protocol_incompatible');
  }

  // 4. C1 P2-4: runAntigravityHostSidecar forwards platform to startAntigravityHostServer,
  //    and startAntigravityHostServer forwards platform to backfillAntigravityDiskIndex!
  {
    const lsPlat = await mockLsServer(t, { csrfToken: 'csrf-r12-sidecar-plat', conversations: new Map() });
    const fakeBin = path.join(fixture.root, 'r12-sidecar-agy.exe');
    fs.writeFileSync(fakeBin, '');

    if (process.platform === 'win32') {
      // 4a. Sidecar with platform: 'linux' ignores lowercase multi_agent_bridge_antigravity_bin in startAntigravityHostServer.
      const dirSidecarLinux = path.join(fixture.root, 'r12-sidecar-linux');
      const stdinLinux = new PassThrough();
      const stderrLinux = new PassThrough();
      const sidecarLinux = runAntigravityHostSidecar({
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: dirSidecarLinux,
          ANTIGRAVITY_LS_ADDRESS: lsPlat.lsAddress,
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-r12-sidecar-plat',
          multi_agent_bridge_antigravity_bin: fakeBin,
          PATH: '',
          LOCALAPPDATA: '',
          USERPROFILE: '',
          HOME: '',
        },
        argv: ['--exit-on-stdin-close'],
        stdin: stdinLinux,
        stderr: stderrLinux,
        platform: 'linux',
        livenessIntervalMs: 0,
      });
      t.after(async () => {
        if (!stdinLinux.writableEnded) stdinLinux.end();
        await sidecarLinux;
      });
      const hostFileLinux = path.join(dirSidecarLinux, 'antigravity-host.json');
      const waitL = Date.now() + 5000;
      while (!fs.existsSync(hostFileLinux) && Date.now() < waitL) await delay(20);
      assert.equal(fs.existsSync(hostFileLinux), true);
      const probeSidecarLinux = await probeAntigravityHost({ stateDir: dirSidecarLinux, env: {} });
      assert.equal(probeSidecarLinux.reachable, true);
      assert.equal(probeSidecarLinux.binaryAvailable, false, 'sidecar(platform:linux) must forward platform to startAntigravityHostServer and ignore lowercase win32 bin env');
      stdinLinux.end();
      assert.equal(await sidecarLinux, 0);

      // Sidecar with platform: 'win32' resolves lowercase multi_agent_bridge_antigravity_bin.
      const dirSidecarWin = path.join(fixture.root, 'r12-sidecar-win');
      const stdinWin = new PassThrough();
      const stderrWin = new PassThrough();
      const sidecarWin = runAntigravityHostSidecar({
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: dirSidecarWin,
          antigravity_ls_address: lsPlat.lsAddress,
          antigravity_csrf_token: 'csrf-r12-sidecar-plat',
          multi_agent_bridge_antigravity_bin: fakeBin,
          PATH: '',
          LOCALAPPDATA: '',
          USERPROFILE: '',
          HOME: '',
        },
        argv: ['--exit-on-stdin-close'],
        stdin: stdinWin,
        stderr: stderrWin,
        platform: 'win32',
        livenessIntervalMs: 0,
      });
      t.after(async () => {
        if (!stdinWin.writableEnded) stdinWin.end();
        await sidecarWin;
      });
      const hostFileWin = path.join(dirSidecarWin, 'antigravity-host.json');
      const waitW = Date.now() + 5000;
      while (!fs.existsSync(hostFileWin) && Date.now() < waitW) await delay(20);
      assert.equal(fs.existsSync(hostFileWin), true);
      const probeSidecarWin = await probeAntigravityHost({ stateDir: dirSidecarWin, env: {} });
      assert.equal(probeSidecarWin.reachable, true);
      assert.equal(probeSidecarWin.binaryAvailable, true, 'sidecar(platform:win32) must resolve lowercase multi_agent_bridge_antigravity_bin');
      stdinWin.end();
      assert.equal(await sidecarWin, 0);

      // 4b. startAntigravityHostServer forwards platform to backfillAntigravityDiskIndex!
      //     Use a drive-relative POSIX path (/...) on same drive so platform:'linux' passes isLocalAbsolutePath
      //     and observe path.posix.join (forward slashes) during background backfill lstat calls.
      const resolvedAppData = path.resolve(path.join(fixture.root, 'r12-bg-appdata'));
      if (path.parse(resolvedAppData).root.toUpperCase() === path.parse(process.cwd()).root.toUpperCase()) {
        const convDir = path.join(resolvedAppData, 'conversations');
        fs.mkdirSync(convDir, { recursive: true });
        for (let i = 1; i <= 50; i++) {
          const id = `99000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
          fs.writeFileSync(path.join(convDir, `${id}.db`), '');
        }
        const posixAppData = `/${resolvedAppData.slice(path.parse(resolvedAppData).root.length).replaceAll('\\', '/')}`;
        const bgConvs = new Map();
        for (let i = 1; i <= 50; i++) {
          const id = `99000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
          bgConvs.set(id, {
            conversationId: id,
            annotations: { title: `BG ${i}`, archived: false },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T09:00:00Z' },
          });
        }
        let getCount = 0;
        const lsBg = http.createServer((req, res) => {
          const chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (req.url === '/product.v1.ConversationService/GetConversation') {
              getCount++;
              const found = bgConvs.get(body.conversationId);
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
        });
        await new Promise(resolve => lsBg.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => lsBg.close(resolve)));
        const lsBgAddr = `127.0.0.1:${lsBg.address().port}`;

        const dirBg = path.join(fixture.root, 'r12-bg-host');
        const bgHost = await startAntigravityHostServer({
          stateDir: dirBg,
          lsAddress: lsBgAddr,
          csrfToken: 'csrf-r12-bg',
          env: {
            ANTIGRAVITY_LS_ADDRESS: lsBgAddr,
            ANTIGRAVITY_APP_DATA_DIR: posixAppData,
          },
          backgroundIndex: true,
          platform: 'linux',
        });
        t.after(() => bgHost.close());

        // Trigger a foreground /list with limit: 1 so boundConversationsDir is set AND uncached items remain for background backfill.
        const listedBg = await listAntigravityConversations({ stateDir: dirBg, env: {}, limit: 1 });
        assert.equal(listedBg.conversations.length, 1);

        // Spy on fs.promises.lstat after /list returns to capture paths built by backfillAntigravityDiskIndex!
        const origPromiseLstat = fs.promises.lstat;
        const backfillStatPaths = [];
        t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
          const str = String(target);
          if (str.includes('r12-bg-appdata') && str.endsWith('.db')) backfillStatPaths.push(str);
          return origPromiseLstat.call(fs.promises, target, ...rest);
        });
        try {
          const waitBg = Date.now() + 3_000;
          while (backfillStatPaths.length === 0 && Date.now() < waitBg) await delay(25);
          assert.ok(backfillStatPaths.length > 0, 'background backfill must scan boundConversationsDir');
          assert.ok(
            backfillStatPaths.every(p => !p.includes('\\') && p.startsWith(posixAppData)),
            `backfillAntigravityDiskIndex must receive forwarded platform:'linux' (POSIX separators), got ${backfillStatPaths[0]}`,
          );
        } finally {
          t.mock.restoreAll();
        }
        await bgHost.close();
      }
    }
  }
});

test('R13 C1 P1-1 / P2-1 / P2-2: getFromHostGroups headroom & failover, pickPriorityError consistency, and per-host /list budgetMs cap', async t => {
  const fixture = await nativeFixture(t);

  async function createMockPskHost(tRef, { lsKey, publishedAt, callerRoles = true, handler }) {
    const generation = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const psk = Buffer.from(token, 'hex');
    const sockets = new Set();
    const server = https.createServer({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      pskCallback: (_sock, id) => (id === generation ? psk : null),
    }, (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        handler(req, res, body);
      });
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    tRef.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    return {
      record: {
        schemaVersion: 1,
        pid: process.pid,
        port: server.address().port,
        generation,
        token,
        publishedAt,
        lsKey,
        ...(callerRoles ? { callerRoles: true } : {}),
      },
      server,
    };
  }

  function writeHostRegistry(stateDir, records) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const [primary, ...hosts] = records;
    fs.writeFileSync(path.join(stateDir, 'antigravity-host.json'), JSON.stringify({ ...primary, hosts }));
  }

  async function closedLoopbackPort() {
    const srv = http.createServer();
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    await new Promise(resolve => srv.close(resolve));
    return port;
  }

  const baseTs = Date.now();

  // 1. C1 P1-1: getFromHostGroups per-group headroom, direct+sibling headroom, same-lsKey failover, and single-host BRIDGE_DEADLINE.
  {
    // 1a. Multi-surface get (2 groups: hung + healthy) completes before outer deadline with ~250ms headroom.
    const dirMultiGet = path.join(fixture.root, 'r13-get-multi');
    const hungGroup = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48301', 'csrf-r13-g1'),
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const okGroup = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48302', 'csrf-r13-g2'),
      publishedAt: baseTs + 1000,
      handler: (_req, res, body) => {
        const payload = JSON.stringify({
          ok: true,
          result: { conversation_id: body.conversationId, title: 'Healthy Get', status: 'idle', archived: false },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirMultiGet, [hungGroup.record, okGroup.record]);

    const callMulti = startCall({ deadlineMs: 1_100 });
    const tMulti = performance.now();
    let targetMulti;
    try {
      targetMulti = await getAntigravityConversation({
        stateDir: dirMultiGet,
        env: {},
        conversationId: 'conv-r13-multi',
        signal: callMulti.signal,
      });
    } finally {
      callMulti.dispose();
    }
    const elapsedMulti = performance.now() - tMulti;
    assert.equal(callMulti.signal.aborted, false, 'multi-surface get must finish before outer deadline');
    assert.equal(targetMulti.conversation_id, 'conv-r13-multi');
    assert.equal(targetMulti.title, 'Healthy Get');
    assert.ok(elapsedMulti < 1_080, `multi-surface get should finish with headroom, took ${Math.round(elapsedMulti)}ms`);

    // 1b. Direct LS match + hung sibling host (hasDirect: true) returns direct target before outer deadline.
    const dirDirectSib = path.join(fixture.root, 'r13-get-direct-sib');
    const directLs = await mockLsServer(t, {
      csrfToken: 'csrf-r13-direct',
      conversations: new Map([
        ['conv-r13-direct', {
          conversationId: 'conv-r13-direct',
          annotations: { title: 'Direct Target' },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T12:00:00Z' },
        }],
      ]),
    });
    const hungSibling = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48303', 'csrf-r13-sib'),
      publishedAt: baseTs + 1000,
      handler: () => { /* intentionally hung */ },
    });
    writeHostRegistry(dirDirectSib, [hungSibling.record]);

    const callDirectSib = startCall({ deadlineMs: 1_100 });
    let resolvedDirect;
    try {
      resolvedDirect = await resolveAntigravityTarget({
        stateDir: dirDirectSib,
        env: { ANTIGRAVITY_LS_ADDRESS: directLs.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r13-direct' },
        conversationId: 'conv-r13-direct',
        signal: callDirectSib.signal,
      });
    } finally {
      callDirectSib.dispose();
    }
    assert.equal(callDirectSib.signal.aborted, false, 'direct+hung-sibling lookup must return direct result before outer deadline');
    assert.equal(resolvedDirect.host, null);
    assert.equal(resolvedDirect.target.title, 'Direct Target');

    // 1c. Same-lsKey failover (group.length === 2: hung primary + healthy backup) succeeds within outer deadline.
    const dirFailover = path.join(fixture.root, 'r13-get-failover');
    const sameLsKey = computeLsKey('127.0.0.1:48304', 'csrf-r13-same');
    const hungPrimary = await createMockPskHost(t, {
      lsKey: sameLsKey,
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const okBackup = await createMockPskHost(t, {
      lsKey: sameLsKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res, body) => {
        const payload = JSON.stringify({
          ok: true,
          result: { conversation_id: body.conversationId, title: 'Backup Get', status: 'idle', archived: false },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirFailover, [hungPrimary.record, okBackup.record]);

    const callFailover = startCall({ deadlineMs: 1_300 });
    let targetBackup;
    try {
      targetBackup = await getAntigravityConversation({
        stateDir: dirFailover,
        env: {},
        conversationId: 'conv-r13-backup',
        signal: callFailover.signal,
      });
    } finally {
      callFailover.dispose();
    }
    assert.equal(callFailover.signal.aborted, false, 'same-lsKey failover must complete before outer deadline');
    assert.equal(targetBackup.title, 'Backup Get');

    // 1d. Single-host lookup (>500ms outer deadline) preserves exact BRIDGE_DEADLINE without headroom slicing!
    const dirSingle = path.join(fixture.root, 'r13-get-single');
    const singleHung = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48305', 'csrf-r13-single'),
      publishedAt: baseTs + 1000,
      handler: () => { /* intentionally hung */ },
    });
    writeHostRegistry(dirSingle, [singleHung.record]);

    const callSingle = startCall({ deadlineMs: 750 });
    try {
      await assert.rejects(
        getAntigravityConversation({
          stateDir: dirSingle,
          env: {},
          conversationId: 'conv-r13-single',
          signal: callSingle.signal,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'single-host lookup must preserve exact BRIDGE_DEADLINE even when rem > 500ms',
      );
    } finally {
      callSingle.dispose();
    }

    // 1e. Tight outer deadline (rem <= 500ms) with multiple groups still preserves exact BRIDGE_DEADLINE.
    const callTightMulti = startCall({ deadlineMs: 250 });
    try {
      await assert.rejects(
        getAntigravityConversation({
          stateDir: dirFailover,
          env: {},
          conversationId: 'conv-r13-tight',
          signal: callTightMulti.signal,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'tight outer deadline (<=500ms) across multi-host group must preserve BRIDGE_DEADLINE',
      );
    } finally {
      callTightMulti.dispose();
    }
  }

  // 2. C1 P2-1: pickPriorityError across listFromHostGroups, getFromHostGroups, and resolveWithDirectLs.
  {
    const deadPort = await closedLoopbackPort();
    const deadRec = (publishedAt, lsKey) => ({
      schemaVersion: 1,
      pid: process.pid,
      port: deadPort,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt,
      lsKey,
      callerRoles: true,
    });
    const host403 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48310', 'csrf-r13-403'),
      publishedAt: baseTs + 2000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: false, reason: 'access_denied', message: 'Denied.', deliveryUnknown: false });
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const hostProto = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48311', 'csrf-r13-proto'),
      publishedAt: baseTs + 1500,
      handler: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>bad</html>');
      },
    });

    // 2a. Same-lsKey group: newer access_denied is NOT overwritten by older route_unavailable in /list or /get.
    const dirSamePrio = path.join(fixture.root, 'r13-prio-same');
    writeHostRegistry(dirSamePrio, [host403.record, deadRec(baseTs + 1000, host403.record.lsKey)]);
    await assert.rejects(
      listAntigravityConversations({ stateDir: dirSamePrio, env: {}, limit: 10 }),
      err => err?.reason === 'access_denied',
      'listFromHostGroups per-group error must prefer newer access_denied over older route_unavailable',
    );
    await assert.rejects(
      getAntigravityConversation({ stateDir: dirSamePrio, env: {}, conversationId: 'conv-r13-p1' }),
      err => err?.reason === 'access_denied',
      'getFromHostGroups per-group error must prefer newer access_denied over older route_unavailable',
    );

    // 2b. Across groups: newer route_unavailable yields to older non-route_unavailable (protocol_incompatible) in /list and /get.
    const dirCrossPrio = path.join(fixture.root, 'r13-prio-cross');
    writeHostRegistry(dirCrossPrio, [
      deadRec(baseTs + 3000, computeLsKey('127.0.0.1:48312', 'csrf-r13-dead-new')),
      hostProto.record,
    ]);
    await assert.rejects(
      listAntigravityConversations({ stateDir: dirCrossPrio, env: {}, limit: 10 }),
      err => err?.reason === 'protocol_incompatible',
      'listFromHostGroups across groups must prefer non-route_unavailable over newer route_unavailable',
    );
    await assert.rejects(
      getAntigravityConversation({ stateDir: dirCrossPrio, env: {}, conversationId: 'conv-r13-p2' }),
      err => err?.reason === 'protocol_incompatible',
      'getFromHostGroups across groups must prefer non-route_unavailable over newer route_unavailable',
    );

    // 2c. Same tier across groups (both non-route_unavailable): newest-first keeps newer access_denied over older protocol_incompatible.
    const dirSameTier = path.join(fixture.root, 'r13-prio-tier');
    writeHostRegistry(dirSameTier, [host403.record, hostProto.record]);
    await assert.rejects(
      listAntigravityConversations({ stateDir: dirSameTier, env: {}, limit: 10 }),
      err => err?.reason === 'access_denied',
      'listFromHostGroups must preserve newest-first priority within non-route_unavailable tier',
    );
    await assert.rejects(
      getAntigravityConversation({ stateDir: dirSameTier, env: {}, conversationId: 'conv-r13-p3' }),
      err => err?.reason === 'access_denied',
      'getFromHostGroups must preserve newest-first priority within non-route_unavailable tier',
    );

    // 2d. resolveWithDirectLs: direct route_unverified (HTTP 408) beats dead sibling host's route_unavailable;
    //     failedPreferredError still takes precedence when present!
    const ls408 = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(408, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'deadline_exceeded' }));
      });
    });
    await new Promise(resolve => ls408.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls408.close(resolve)));
    const ls408Addr = `127.0.0.1:${ls408.address().port}`;

    const dirDirectDeadSib = path.join(fixture.root, 'r13-direct-408-dead-sib');
    const deadSibRec = deadRec(baseTs + 1000, computeLsKey('127.0.0.1:48313', 'csrf-r13-deadsib'));
    writeHostRegistry(dirDirectDeadSib, [deadSibRec]);

    await assert.rejects(
      getAntigravityConversation({
        stateDir: dirDirectDeadSib,
        env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r13-408' },
        conversationId: 'conv-r13-408',
      }),
      err => err?.reason === 'route_unverified',
      'resolveWithDirectLs must preserve direct route_unverified over dead sibling route_unavailable',
    );

    const deadPreferred = deadRec(baseTs + 2000, computeLsKey('127.0.0.1:48314', 'csrf-r13-deadpref'));
    await assert.rejects(
      sendToAntigravity({
        stateDir: dirDirectDeadSib,
        env: { ANTIGRAVITY_LS_ADDRESS: ls408Addr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r13-408' },
        conversationId: 'conv-r13-408',
        text: 'hello',
        preferredHost: deadPreferred,
      }),
      err => err?.reason === 'route_unavailable' && err?.unreachableHost === true,
      'resolveWithDirectLs must preserve failedPreferredError when preferredHost died pre-write',
    );
  }

  // 3. C1 P2-2: listFromHostGroups caps per-host request body budgetMs below hostTimeoutMs!
  {
    const dirBudget = path.join(fixture.root, 'r13-list-budget');
    const sharedKey = computeLsKey('127.0.0.1:48320', 'csrf-r13-budget');
    const seenBodies0 = [];
    const seenBodies1 = [];
    const failFastHost = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 2000,
      handler: (_req, res, body) => {
        seenBodies0.push(body);
        const payload = JSON.stringify({ ok: false, reason: 'route_unavailable', message: 'busy', deliveryUnknown: false });
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const okHost = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res, body) => {
        seenBodies1.push(body);
        const payload = JSON.stringify({ ok: true, result: { conversations: [], warnings: [] } });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    writeHostRegistry(dirBudget, [failFastHost.record, okHost.record]);

    // 3a. With 6_000ms outer deadline: listBudgetFromSignal is ~5_000ms, host0 hostTimeoutMs is ~2_875ms,
    //     so host0's body.budgetMs must be capped well below host1's outer list budget (~2_375ms vs ~5_000ms)!
    const callBudget = startCall({ deadlineMs: 6_000 });
    try {
      await listAntigravityConversations({ stateDir: dirBudget, env: {}, limit: 15, signal: callBudget.signal });
    } finally {
      callBudget.dispose();
    }
    assert.equal(seenBodies0.length, 1);
    assert.equal(seenBodies1.length, 1);
    assert.ok(
      seenBodies0[0].budgetMs >= 1_000 && seenBodies0[0].budgetMs <= 2_400,
      `host0 budgetMs must be capped below half-group hostTimeoutMs (1000..2400ms), got ${seenBodies0[0].budgetMs}`,
    );
    assert.ok(
      seenBodies1[0].budgetMs > seenBodies0[0].budgetMs + 500 && seenBodies1[0].budgetMs <= 5_000,
      `host1 budgetMs should stay bounded by outer list budget and well above host0 (${seenBodies0[0].budgetMs}ms), got ${seenBodies1[0].budgetMs}`,
    );

    // 3b. With NO outer deadline and group.length === 2: host0 gets ~7_500ms timeout -> body.budgetMs capped at ~7_000ms!
    seenBodies0.length = 0;
    seenBodies1.length = 0;
    await listAntigravityConversations({ stateDir: dirBudget, env: {}, limit: 15 });
    assert.equal(seenBodies0.length, 1);
    assert.ok(
      seenBodies0[0].budgetMs >= 6_500 && seenBodies0[0].budgetMs <= 7_000,
      `unbounded multi-host group must cap host0 budgetMs below 7500ms (~7000ms), got ${seenBodies0[0].budgetMs}`,
    );

    // 3c. Single host with NO outer deadline: omits budgetMs (unchanged).
    const dirSingleBudget = path.join(fixture.root, 'r13-list-budget-single');
    writeHostRegistry(dirSingleBudget, [okHost.record]);
    seenBodies1.length = 0;
    await listAntigravityConversations({ stateDir: dirSingleBudget, env: {}, limit: 15 });
    assert.equal(seenBodies1.length, 1);
    assert.equal(seenBodies1[0].budgetMs, undefined);
  }
});

test('R14 C1 P1-1 / P2-1 / P2-2 / P2-3: probeHostsConcurrently headroom & deadlineSignal, single-host /list deadline, direct+sibling /list headroom, and direct-vs-sibling priority errors', async t => {
  const fixture = await nativeFixture(t);

  async function createMockPskHost(tRef, { lsKey, publishedAt, callerRoles = true, handler }) {
    const generation = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const psk = Buffer.from(token, 'hex');
    const sockets = new Set();
    const server = https.createServer({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      pskCallback: (_sock, id) => (id === generation ? psk : null),
    }, (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        handler(req, res, body);
      });
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    tRef.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    return {
      record: {
        schemaVersion: 1,
        pid: process.pid,
        port: server.address().port,
        generation,
        token,
        publishedAt,
        lsKey,
        ...(callerRoles ? { callerRoles: true } : {}),
      },
      server,
    };
  }

  function writeHostRegistry(stateDir, records) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const [primary, ...hosts] = records;
    fs.writeFileSync(path.join(stateDir, 'antigravity-host.json'), JSON.stringify({ ...primary, hosts }));
  }

  async function closedLoopbackPort() {
    const srv = http.createServer();
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    await new Promise(resolve => srv.close(resolve));
    return port;
  }

  async function withKeepAlive(fn) {
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      return await fn();
    } finally {
      clearTimeout(keepAlive);
    }
  }

  const baseTs = Date.now();

  // 1. C1 P1-1: probeHostsConcurrently headroom + deadlineSignal
  {
    const lsAddrMatch = '127.0.0.1:48401';
    const lsTokenMatch = 'csrf-r14-p1-match';
    const sharedKey = computeLsKey(lsAddrMatch, lsTokenMatch);
    const hungNewer = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const healthyOlder = await createMockPskHost(t, {
      lsKey: sharedKey,
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({
          ok: true,
          lsReachable: true,
          binaryAvailable: true,
          callerRoles: true,
          version: '2.0.0',
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const hungOther = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48402', 'csrf-r14-p1-other'),
      publishedAt: baseTs + 1500,
      handler: () => { /* intentionally hung */ },
    });

    // 1a. Multi-host probeAntigravityHost (hung newer + healthy older, 1_100ms deadline):
    //     finishes with 250ms headroom so hung newer host never kills healthy older host.
    const dirMultiProbe = path.join(fixture.root, 'r14-probe-multi');
    writeHostRegistry(dirMultiProbe, [hungNewer.record, healthyOlder.record]);
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 1_100 });
      const t0 = performance.now();
      let probe;
      try {
        probe = await probeAntigravityHost({ stateDir: dirMultiProbe, env: {}, signal: call.signal });
      } finally {
        call.dispose();
      }
      const elapsed = performance.now() - t0;
      assert.equal(call.signal.aborted, false, 'multi-host probeAntigravityHost must finish before outer deadline');
      assert.equal(probe.reachable, true);
      assert.equal(probe.mode, 'host');
      assert.equal(probe.binaryAvailable, true);
      assert.ok(elapsed < 1_080, `multi-host probe should complete with headroom, took ${Math.round(elapsed)}ms`);
    });

    // 1b. Multi-host findLiveAntigravityHostForLs (hung newer + healthy older on same lsKey, 1_100ms deadline):
    //     returns the healthy older host before outer deadline.
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 1_100 });
      let found;
      try {
        found = await findLiveAntigravityHostForLs({
          stateDir: dirMultiProbe,
          lsAddress: lsAddrMatch,
          csrfToken: lsTokenMatch,
          signal: call.signal,
        });
      } finally {
        call.dispose();
      }
      assert.equal(call.signal.aborted, false, 'multi-host findLiveAntigravityHostForLs must finish before outer deadline');
      assert.equal(found?.generation, healthyOlder.record.generation);
    });

    // 1c. Single-host probeAntigravityHost (750ms deadline > 500ms):
    //     signalBinds === true (zero local timer) -> exact BRIDGE_DEADLINE, not route_unverified!
    const dirSingleProbe = path.join(fixture.root, 'r14-probe-single');
    writeHostRegistry(dirSingleProbe, [hungNewer.record]);
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 750 });
      try {
        await assert.rejects(
          probeAntigravityHost({ stateDir: dirSingleProbe, env: {}, signal: call.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
          'single-host probeAntigravityHost must preserve exact BRIDGE_DEADLINE',
        );
      } finally {
        call.dispose();
      }
    });

    // 1d. Multi-host probeAntigravityHost with tight deadline (<= 500ms):
    //     signalBinds === true -> exact BRIDGE_DEADLINE.
    const dirBothHung = path.join(fixture.root, 'r14-probe-both-hung');
    writeHostRegistry(dirBothHung, [hungNewer.record, hungOther.record]);
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 250 });
      try {
        await assert.rejects(
          probeAntigravityHost({ stateDir: dirBothHung, env: {}, signal: call.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
          'tight-deadline multi-host probe must preserve exact BRIDGE_DEADLINE',
        );
      } finally {
        call.dispose();
      }
    });
  }

  // 2. C1 P2-1: listFromHostGroups single-host /list preserves exact BRIDGE_DEADLINE (> 500ms) while multi-group still slices.
  {
    const hungHost = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48410', 'csrf-r14-p21-hung'),
      publishedAt: baseTs + 2000,
      handler: () => { /* intentionally hung */ },
    });
    const okHost = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48411', 'csrf-r14-p21-ok'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({
          ok: true,
          result: {
            conversations: [{ conversation_id: 'conv-r14-ok', title: 'Healthy Sibling', status: 'idle', updated_at: '2026-12-28T12:00:00Z' }],
            warnings: [],
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });

    // 2a. Single-host /list with 750ms deadline hits exact BRIDGE_DEADLINE (not premature route_unverified 250ms early).
    const dirSingleList = path.join(fixture.root, 'r14-list-single');
    writeHostRegistry(dirSingleList, [hungHost.record]);
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 750 });
      try {
        await assert.rejects(
          listAntigravityConversations({ stateDir: dirSingleList, env: {}, limit: 10, signal: call.signal }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
          'single-host /list must hit exact BRIDGE_DEADLINE instead of premature route_unverified',
        );
      } finally {
        call.dispose();
      }
    });

    // 2b. Multi-group /list with 1_100ms deadline still slices budget and returns healthy older group.
    const dirMultiList = path.join(fixture.root, 'r14-list-multi');
    writeHostRegistry(dirMultiList, [hungHost.record, okHost.record]);
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 1_100 });
      let listed;
      try {
        listed = await listAntigravityConversations({ stateDir: dirMultiList, env: {}, limit: 10, signal: call.signal });
      } finally {
        call.dispose();
      }
      assert.equal(call.signal.aborted, false, 'multi-group /list must finish with headroom');
      assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['conv-r14-ok']);
    });
  }

  // 3. C1 P2-2: listAntigravityConversations caps direct LS timeout below rem when otherGroups.length > 0 and 500 < rem <= 1250.
  {
    const hungDirectSockets = new Set();
    const hungDirectLs = http.createServer((_req, _res) => { /* intentionally hung */ });
    hungDirectLs.on('connection', sock => {
      hungDirectSockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => hungDirectSockets.delete(sock));
    });
    await new Promise(resolve => hungDirectLs.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const sock of hungDirectSockets) sock.destroy();
      await new Promise(resolve => hungDirectLs.close(resolve));
    });
    const hungDirectAddr = `127.0.0.1:${hungDirectLs.address().port}`;

    const healthySibling = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48420', 'csrf-r14-p22-sib'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({
          ok: true,
          result: {
            conversations: [{ conversation_id: 'conv-r14-sib-p22', title: 'Sibling Survived', status: 'idle', updated_at: '2026-12-28T12:00:00Z' }],
            warnings: [],
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const dirDirectSibList = path.join(fixture.root, 'r14-direct-sib-list');
    writeHostRegistry(dirDirectSibList, [healthySibling.record]);

    // With 950ms deadline (500 < rem <= 1250), listBudgetFromSignal() returns 1_000ms > 950ms,
    // so capping directTimeoutMs to rem - 250ms lets hung direct LS fail softly while healthy sibling succeeds!
    await withKeepAlive(async () => {
      const call = startCall({ deadlineMs: 950 });
      let listed;
      try {
        listed = await listAntigravityConversations({
          stateDir: dirDirectSibList,
          env: { ANTIGRAVITY_LS_ADDRESS: hungDirectAddr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-p22-direct' },
          limit: 10,
          signal: call.signal,
        });
      } finally {
        call.dispose();
      }
      assert.equal(call.signal.aborted, false, 'hung direct LS in 500<rem<=1250 window must not kill healthy sibling host');
      assert.deepEqual(listed.conversations.map(c => c.conversation_id), ['conv-r14-sib-p22']);
      assert.ok(listed.warnings.some(w => /Direct Antigravity Language Server environment was unreachable/i.test(w)));
    });
  }

  // 4. C1 P2-3: pickPriorityError between direct LS and sibling hosts in listFromHostGroups & resolveWithDirectLs.
  {
    const deadPort = await closedLoopbackPort();
    const deadDirectAddr = `127.0.0.1:${deadPort}`;
    const deadSibRec = (publishedAt, lsKey) => ({
      schemaVersion: 1,
      pid: process.pid,
      port: deadPort,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt,
      lsKey,
      callerRoles: true,
    });

    const ls401 = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
      });
    });
    await new Promise(resolve => ls401.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls401.close(resolve)));
    const ls401Addr = `127.0.0.1:${ls401.address().port}`;

    const ls404 = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
      });
    });
    await new Promise(resolve => ls404.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ls404.close(resolve)));
    const ls404Addr = `127.0.0.1:${ls404.address().port}`;

    const host403 = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48430', 'csrf-r14-403'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: false, reason: 'access_denied', message: 'Sibling denied.', deliveryUnknown: false });
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });
    const hostProto = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48431', 'csrf-r14-proto'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>not-json</html>');
      },
    });
    const hostNotFound = await createMockPskHost(t, {
      lsKey: computeLsKey('127.0.0.1:48432', 'csrf-r14-notfound'),
      publishedAt: baseTs + 1000,
      handler: (_req, res) => {
        const payload = JSON.stringify({ ok: false, reason: 'target_unavailable', message: 'Not found.', deliveryUnknown: false, notFound: true });
        res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      },
    });

    // 4a. listFromHostGroups: dead direct LS (route_unavailable) + sibling host returning access_denied -> throws access_denied!
    const dirListDeadDirectSib403 = path.join(fixture.root, 'r14-p23-list-dead-direct-sib403');
    writeHostRegistry(dirListDeadDirectSib403, [host403.record]);
    await assert.rejects(
      listAntigravityConversations({
        stateDir: dirListDeadDirectSib403,
        env: { ANTIGRAVITY_LS_ADDRESS: deadDirectAddr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-dead-direct' },
        limit: 10,
      }),
      err => err?.reason === 'access_denied',
      'listFromHostGroups must prefer specific sibling access_denied over dead direct route_unavailable',
    );

    // 4b. listFromHostGroups: direct LS access_denied + sibling protocol_incompatible -> direct wins specific-tier tie!
    const dirListDirect401SibProto = path.join(fixture.root, 'r14-p23-list-direct401-sibproto');
    writeHostRegistry(dirListDirect401SibProto, [hostProto.record]);
    await assert.rejects(
      listAntigravityConversations({
        stateDir: dirListDirect401SibProto,
        env: { ANTIGRAVITY_LS_ADDRESS: ls401Addr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-401' },
        limit: 10,
      }),
      err => err?.reason === 'access_denied',
      'listFromHostGroups must keep direct specific error on tie with sibling specific error',
    );

    // 4c. resolveWithDirectLs: direct LS access_denied + dead sibling host (route_unavailable) -> throws direct access_denied!
    const dirResolveDirect401DeadSib = path.join(fixture.root, 'r14-p23-resolve-direct401-deadsib');
    writeHostRegistry(dirResolveDirect401DeadSib, [deadSibRec(baseTs + 1000, computeLsKey('127.0.0.1:48433', 'csrf-r14-deadsib1'))]);
    await assert.rejects(
      getAntigravityConversation({
        stateDir: dirResolveDirect401DeadSib,
        env: { ANTIGRAVITY_LS_ADDRESS: ls401Addr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-401' },
        conversationId: 'conv-r14-p23-c',
      }),
      err => err?.reason === 'access_denied',
      'resolveWithDirectLs must preserve direct access_denied over dead sibling route_unavailable',
    );

    // 4d. resolveWithDirectLs: dead direct LS (route_unavailable) + sibling host protocol_incompatible -> throws protocol_incompatible!
    const dirResolveDeadDirectSibProto = path.join(fixture.root, 'r14-p23-resolve-deaddirect-sibproto');
    writeHostRegistry(dirResolveDeadDirectSibProto, [hostProto.record]);
    await assert.rejects(
      getAntigravityConversation({
        stateDir: dirResolveDeadDirectSibProto,
        env: { ANTIGRAVITY_LS_ADDRESS: deadDirectAddr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-dead-direct2' },
        conversationId: 'conv-r14-p23-d',
      }),
      err => err?.reason === 'protocol_incompatible',
      'resolveWithDirectLs must prefer sibling protocol_incompatible over dead direct route_unavailable',
    );

    // 4e. resolveWithDirectLs: direct LS target_unavailable + dead sibling host (route_unavailable) -> throws route_unavailable!
    const dirResolve404DeadSib = path.join(fixture.root, 'r14-p23-resolve-404-deadsib');
    writeHostRegistry(dirResolve404DeadSib, [deadSibRec(baseTs + 1000, computeLsKey('127.0.0.1:48434', 'csrf-r14-deadsib2'))]);
    await assert.rejects(
      getAntigravityConversation({
        stateDir: dirResolve404DeadSib,
        env: { ANTIGRAVITY_LS_ADDRESS: ls404Addr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-404' },
        conversationId: 'conv-r14-p23-e',
      }),
      err => err?.reason === 'route_unavailable',
      'resolveWithDirectLs must throw sibling route_unavailable when direct returned target_unavailable',
    );

    // 4f. resolveWithDirectLs: dead direct LS (route_unavailable) + sibling target_unavailable -> throws target_unavailable with viaSharedHost: true!
    const dirResolveDeadDirectSib404 = path.join(fixture.root, 'r14-p23-resolve-deaddirect-sib404');
    writeHostRegistry(dirResolveDeadDirectSib404, [hostNotFound.record]);
    await assert.rejects(
      getAntigravityConversation({
        stateDir: dirResolveDeadDirectSib404,
        env: { ANTIGRAVITY_LS_ADDRESS: deadDirectAddr, ANTIGRAVITY_CSRF_TOKEN: 'csrf-r14-dead-direct3' },
        conversationId: 'conv-r14-p23-f',
      }),
      err => err?.reason === 'target_unavailable' && err?.viaSharedHost === true,
      'resolveWithDirectLs must throw shared-host target_unavailable with viaSharedHost when direct is unreachable',
    );
  }
});
