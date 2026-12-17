import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  findLiveAntigravityHostForLs,
  getAntigravityConversation,
  getAntigravityHosts,
  listAntigravityConversations,
  probeAntigravityHost,
  resolveAntigravityTarget,
  sendToAntigravity,
  startAntigravityHostServer,
} from '../lib/providers/antigravity/host.mjs';
import { createAntigravityListState, probeAntigravityLsHealth } from '../lib/providers/antigravity/client.mjs';
import { antigravityProvider } from '../lib/providers/antigravity/index.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { currentTraceId, hashRef, readDiagnosticEvents, resetDiagnosticsCache, runWithDiagContext } from '../lib/diagnostics.mjs';
import { runAntigravityHostSidecar } from '../scripts/antigravity-host.mjs';
import { nativeFixture } from './native-helpers.mjs';

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));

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
    req.setTimeout(5000, () => req.destroy(new Error('PSK request timed out')));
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
  assert.equal(readJsonl(ideLog).length, 1);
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
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(hostFile) && Date.now() < deadline) await delay(20);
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
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lsAddress = `127.0.0.1:${server.address().port}`;

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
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
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...convs.values()] }));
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
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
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

  // 1. Hung agy send timed out via CallDeadlineError -> both caller and ag_host flush correlated spans under default warn level!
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
    err => err.deliveryUnknown === true && err.reason === 'deadline',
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

  // 2. Older or pre-2.1.1 host triggers antigravity_host_version warning with version_mismatch!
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

  // 3b. Sidecar dedup_existing detects a legacy pre-2.1.1 host (no version field on /health) and logs version_mismatch!
  const legacyStateDir = path.join(fixture.root, 'legacy-dedup-state');
  fs.mkdirSync(legacyStateDir, { recursive: true, mode: 0o700 });
  const legacyGen = crypto.randomUUID();
  const legacyToken = crypto.randomBytes(16).toString('hex');
  const legacyPsk = Buffer.from(legacyToken, 'hex');
  const legacyServer = https.createServer({
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'PSK-AES128-GCM-SHA256',
    secureOptions: crypto.constants.SSL_OP_NO_TICKET,
    pskCallback: (_sock, id) => (id === legacyGen ? legacyPsk : null),
  }, (req, res) => {
    req.resume();
    req.on('end', () => {
      const body = Buffer.from(JSON.stringify({ ok: true, pid: process.pid, binaryAvailable: true, lsReachable: true }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
      res.end(body);
    });
  });
  await new Promise(resolve => legacyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => legacyServer.close(resolve)));
  const legacyLsKey = crypto.createHmac('sha256', csrfToken).update(lsAddress).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(legacyStateDir, 'antigravity-host.json'), JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: legacyServer.address().port,
    generation: legacyGen,
    token: legacyToken,
    publishedAt: Date.now(),
    lsKey: legacyLsKey,
    hosts: [],
  }));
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
