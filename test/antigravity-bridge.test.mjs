import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runAntigravityCallerHook } from '../hooks/antigravity-caller.mjs';
import { antigravityConversationId, BRIDGE_SERVER_NAMES, CALLER_TTL_MS, hasAntigravityCallerMetadata, hasAntigravitySubagentMetadata, hasFreshAntigravityCaller, hashAntigravityArgs, lookupAntigravityCaller, normalizeBridgeToolName, recordAntigravityCaller, recordDeniedAntigravityCall, resolveAntigravityCaller, TOOL_ARGS_TTL_MS } from '../lib/providers/antigravity/caller.mjs';
import {
  ANTIGRAVITY_PARTIAL_LIST_WARNING,
  ANTIGRAVITY_STALE_LIST_WARNING,
  createAntigravityListState,
  discoverDiskCandidateIds,
  getAntigravityConversationDirect,
  listAntigravityConversationsDirect,
  sendAntigravityMessageDirect,
} from '../lib/providers/antigravity/client.mjs';
import { computeLsKey, listAntigravityConversations, probeAntigravityHost, startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { antigravityProvider } from '../lib/providers/antigravity/index.mjs';
import { getBridgeConversation } from '../lib/bridge-history.mjs';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import { failure } from '../lib/outcome.mjs';
import { defaultStateDir } from '../lib/state-directory.mjs';
import { readProcessStart, stopProcessProbe } from '../lib/providers/claude/process.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { runAntigravityHostSidecar } from '../scripts/antigravity-host.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const mcpScriptPath = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));
const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';

const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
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

async function claudeSessionFixture(t, root, cwd, { sessionId = crypto.randomUUID(), name = 'Claude Session' } = {}) {
  const registryDir = path.join(root, `claude-reg-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const record = {
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd,
    name,
    version: '2.1.335',
    status: 'idle',
  };
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify(record));
  const hash = crypto.createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  const token = '2'.repeat(32);
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${hash}.key`), JSON.stringify({
    peerToken: token,
    procStartFt: procStart,
    pidDomain,
  }));
  const processProbe = async pid => (pid === process.pid ? { start: procStart } : { missing: true });
  return { registryDir, sessionId, pipe, token, processProbe };
}

async function codexDesktopFixture(t, cwd, { threadId = `codex-${crypto.randomUUID().slice(0, 8)}`, title = 'Codex Task' } = {}) {
  const sentPrompts = [];
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool, listThreadsTool] } }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'list_threads') {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            success: true,
            contentItems: [{
              type: 'inputText',
              text: JSON.stringify({
                threads: [{ id: threadId, kind: 'codex', hostId: 'local', title, status: 'idle', cwd }],
              }),
            }],
          },
        }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'send_message_to_thread') {
        sentPrompts.push(message.params.arguments);
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: 'sent' }] },
        }));
      }
    },
  });
  return { pipe, threadId, sentPrompts };
}

async function invokeCallerHook(payload, env, argv = []) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  stdout.setEncoding('utf8');
  stdout.on('data', chunk => { output += chunk; });
  const run = runAntigravityCallerHook({ stdin, stdout, env, argv });
  stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  await run;
  const isPreToolUse = argv.includes('--event=PreToolUse') || (payload && typeof payload === 'object' && (payload.hookEventName ?? payload.hook_event_name ?? payload.event) === 'PreToolUse');
  assert.equal(output, isPreToolUse ? '' : '{}\n');
  return output;
}

async function createInMemoryMcpClient(t, { env = {}, clientInfo = { name: 'test-client', version: '1.0.0' }, executor } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const effectiveEnv = env.MULTI_AGENT_BRIDGE_STATE_DIR || env.MULTI_AGENT_BRIDGE_LOG !== undefined
    ? env
    : { MULTI_AGENT_BRIDGE_LOG: 'off', ...env };
  const serverDone = runMcpServer({ input, output, env: effectiveEnv, ...(executor ? { executor } : {}) });
  const pending = new Map();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP request ${method} timed out`));
    }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  t.after(async () => {
    input.end();
    await serverDone;
  });
  const initReply = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
  notify('notifications/initialized', {});
  return { request, initReply, close: async () => { input.end(); await serverDone; } };
}

test('list_conversations({ app: "antigravity" }) works direct and via host proxy and validates limits', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-list-test';
  const conversations = new Map([
    ['ag-1', { conversationId: 'ag-1', annotations: { title: 'First AG', projectId: 'p1' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T00:00:00Z' }],
    ['ag-2', { conversationId: 'ag-2', annotations: { title: 'Second AG', projectId: 'p2' }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T01:00:00Z' }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // Direct mode
  const direct = await executeBridgeTool('list_conversations', { app: 'antigravity', limit: 1 }, {
    stateDir: fixture.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
  });
  assert.equal(direct.app, 'antigravity');
  assert.equal(direct.conversations.length, 1);
  assert.deepEqual(direct.conversations[0], {
    id: 'ag-1',
    app: 'antigravity',
    title: 'First AG',
    status: 'idle',
    cwd: '',
    project_id: 'p1',
    updated_at: '2026-12-06T00:00:00Z',
  });
  assert.deepEqual(direct.warnings, []);

  // Host-proxy mode (caller env has NO ANTIGRAVITY_* vars)
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
  });
  t.after(() => host.close());

  const proxied = await executeBridgeTool('list_conversations', { app: 'antigravity', limit: 100 }, {
    stateDir: fixture.stateDir,
    env: {},
  });
  assert.equal(proxied.app, 'antigravity');
  assert.equal(proxied.conversations.length, 2);

  // Rejects limit: 0 and limit: 101
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'antigravity', limit: 0 }, { stateDir: fixture.stateDir, env: {} }),
    err => err.reason === 'invalid_argument',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'antigravity', limit: 101 }, { stateDir: fixture.stateDir, env: {} }),
    err => err.reason === 'invalid_argument',
  );
});

test('Codex -> Antigravity send covers idle/running, framing, idempotency, conflict, retry_failed, 404, NUL, oversized, and rejects transport', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-codex-to-ag';
  const logFile = path.join(fixture.root, 'codex-to-ag.jsonl');
  const scenarioFile = path.join(fixture.root, 'codex-to-ag-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'ok', logFile }));

  const conversations = new Map([
    ['ag-idle', { conversationId: 'ag-idle', annotations: { title: 'Idle AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['ag-busy', { conversationId: 'ag-busy', annotations: { title: 'Busy AG' }, state: { runState: 'RUN_STATE_RUNNING' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_SCENARIO_FILE: scenarioFile },
  });
  t.after(() => host.close());

  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-sender-1' });
  const codexContext = {
    stateDir: fixture.stateDir,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Rejects transport on Antigravity sends
  await assert.rejects(
    executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-idle', message: 'hi', transport: 'desktop' }, codexContext),
    err => err.reason === 'invalid_argument',
  );
  assert.equal(readJsonl(logFile).length, 0);

  // Send to idle target
  const idleRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Hello idle Antigravity',
    message_id: 'msg-idle-1',
  }, codexContext);
  assert.equal(idleRes.delivery.status, 'submitted');
  assert.deepEqual(idleRes.delivery.from, { app: 'codex', id: codex.threadId });
  assert.deepEqual(idleRes.delivery.to, { app: 'antigravity', id: 'ag-idle' });
  assert.equal(idleRes.delivery.accepted_into_queue, undefined);
  assert.equal(idleRes.outcome.reason, 'submitted');
  assert.equal(idleRes.summary, 'Handed off; recipient outcome unknown.');

  const callsAfterIdle = readJsonl(logFile);
  assert.equal(callsAfterIdle.length, 1);
  assert.match(callsAfterIdle[0].content, /^<cross-session-message from-kind="codex" from-id="codex-sender-1" bridge-message="msg-idle-1">/);
  assert.match(callsAfterIdle[0].content, /Hello idle Antigravity/);
  assert.match(callsAfterIdle[0].content, /<\/cross-session-message>$/);

  // Idempotent replay with same message_id returns already_submitted without invoking CLI again
  const replayRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Hello idle Antigravity',
    message_id: 'msg-idle-1',
  }, codexContext);
  assert.equal(replayRes.outcome.reason, 'already_submitted');
  assert.equal(readJsonl(logFile).length, 1);

  // id_conflict on changed body with same message_id
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Different text',
      message_id: 'msg-idle-1',
    }, codexContext),
    err => err.reason === 'id_conflict' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 1);

  // Send to running target -> accepted_into_queue: true
  const busyRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-busy',
    message: 'Queue into busy Antigravity',
    message_id: 'msg-busy-1',
  }, codexContext);
  assert.equal(busyRes.delivery.status, 'submitted');
  assert.equal(busyRes.delivery.accepted_into_queue, true);
  assert.equal(busyRes.summary, 'Accepted into the recipient’s queue. No resend needed.');
  assert.equal(readJsonl(logFile).length, 2);

  // Pre-write dispatch failure -> recorded failed -> retry_failed: true succeeds
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'pre_delivery_error', logFile }));
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Retry me',
      message_id: 'msg-retry-1',
    }, codexContext),
    err => err.reason === 'request_rejected' && err.outcome?.delivered === false && err.outcome?.record?.status === 'failed',
  );
  assert.equal(readJsonl(logFile).length, 3);

  // Without retry_failed: true, replay refuses without firing CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Retry me',
      message_id: 'msg-retry-1',
    }, codexContext),
    err => err.reason === 'request_rejected' && /retry_failed/.test(err.message),
  );
  assert.equal(readJsonl(logFile).length, 3);

  // Fix CLI and retry with retry_failed: true
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'ok', logFile }));
  const retried = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Retry me',
    message_id: 'msg-retry-1',
    retry_failed: true,
  }, codexContext);
  assert.equal(retried.delivery.status, 'submitted');
  assert.equal(readJsonl(logFile).length, 4);

  // 404 target fails pre-write BEFORE recording or invoking CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-does-not-exist',
      message: 'Never sent',
      message_id: 'msg-404-unrecorded',
    }, codexContext),
    err => err.reason === 'target_unavailable' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 4);

  // NUL and Windows oversized fail pre-write BEFORE recording or invoking CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'bad\0nul',
      message_id: 'msg-nul-unrecorded',
    }, codexContext),
    err => err.reason === 'invalid_argument' && err.outcome?.delivered === false,
  );
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'x'.repeat(28_100),
      message_id: 'msg-big-unrecorded',
    }, codexContext),
    err => err.reason === 'queued_message_too_long' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 4);

  const ledger = await executeBridgeTool('list_deliveries', {}, codexContext);
  const recordedIds = new Set(ledger.deliveries.map(d => d.message_id));
  assert.equal(recordedIds.has('msg-404-unrecorded'), false);
  assert.equal(recordedIds.has('msg-nul-unrecorded'), false);
  assert.equal(recordedIds.has('msg-big-unrecorded'), false);
});

test('Claude -> Antigravity delivers through TLS-PSK host proxy with zero ANTIGRAVITY_* env vars', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-claude-to-ag';
  const logFile = path.join(fixture.root, 'claude-to-ag.jsonl');
  const conversations = new Map([
    ['ag-target', { conversationId: 'ag-target', annotations: { title: 'Target AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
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

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  const listed = await executeBridgeTool('list_conversations', { app: 'antigravity' }, claudeContext);
  assert.deepEqual(listed.conversations.map(c => c.id), ['ag-target']);

  const sent = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-target',
    message: 'Greetings from Claude Code',
    message_id: 'claude-msg-1',
  }, claudeContext);
  assert.equal(sent.delivery.status, 'submitted');
  assert.deepEqual(sent.delivery.from, { app: 'claude', id: claude.sessionId });
  assert.deepEqual(sent.delivery.to, { app: 'antigravity', id: 'ag-target' });

  const calls = readJsonl(logFile);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, new RegExp(`from-kind="claude" from-id="${claude.sessionId}"`));
  assert.match(calls[0].content, /Greetings from Claude Code/);
});

test('Antigravity -> Claude and Antigravity -> Codex cover _meta, PreInvocation/PreToolUse hooks, disambiguation, env, wrong_tool, and ledger isolation', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd, { name: 'Target Claude' });
  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-target-1', title: 'Target Codex' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

  const baseAgContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // List Claude conversations from Antigravity
  const claudeList = await executeBridgeTool('list_conversations', { app: 'claude' }, baseAgContext);
  assert.equal(claudeList.app, 'claude');
  assert.equal(claudeList.conversations.length, 1);
  assert.equal(claudeList.conversations[0].id, claude.sessionId);

  // (a) Caller identified via _meta
  const sentViaMeta = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via _meta',
    message_id: 'ag-meta-1',
  }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.deepEqual(sentViaMeta.delivery.from, { app: 'antigravity', id: 'ag-conv-meta' });
  assert.equal(claude.pipe.messages.at(-1).message.type, 'user');
  assert.match(claude.pipe.messages.at(-1).message.message.content, /\[From Antigravity conversation "ag-conv-meta"; bridge message "ag-meta-1"\]/);

  // (b) PreInvocation alone fails closed for send (HIGH-1); PreToolUse verifies and consumes atomically
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-conv-hook-1', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const hookSendArgs = {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via PreToolUse hook',
    message_id: 'ag-hook-1',
  };
  await assert.rejects(
    executeBridgeTool('send', hookSendArgs, baseAgContext),
    err => err.reason === 'caller_unverified',
  );
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-1',
      toolName: 'send',
      toolInput: hookSendArgs,
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentViaHook = await executeBridgeTool('send', hookSendArgs, baseAgContext);
  assert.deepEqual(sentViaHook.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-1' });
  // Replaying an un-hooked call after atomic consumption fails closed with caller_unverified
  await assert.rejects(
    executeBridgeTool('send', { ...hookSendArgs, message_id: 'ag-hook-1-replay-attempt' }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Fail-closed caller_unverified when 2 distinct Antigravity conversations are simultaneously active via PreInvocation
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-conv-hook-2', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'Ambiguous caller',
      message_id: 'ag-ambiguous-1',
    }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Disambiguation 1: PreToolUse argsHash uniquely identifies ag-conv-hook-2
  const disambigArgs = {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Disambiguated via PreToolUse argsHash',
    message_id: 'ag-disambig-args',
  };
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-2',
      toolName: 'mcp__multi-agent-bridge__send',
      toolInput: disambigArgs,
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentByArgs = await executeBridgeTool('send', disambigArgs, baseAgContext);
  assert.deepEqual(sentByArgs.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-2' });

  // Disambiguation 2: PreToolUse toolCallId uniquely identifies ag-conv-hook-1
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-1',
      toolCallId: 'tool-call-unique-99',
      toolName: 'send',
      toolInput: { app: 'claude', target_id: claude.sessionId, message: 'other' },
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentByCallId = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Disambiguated via toolCallId',
    message_id: 'ag-disambig-callid',
  }, {
    ...baseAgContext,
    metadata: { 'antigravity/toolCallId': 'tool-call-unique-99' },
  });
  assert.deepEqual(sentByCallId.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-1' });

  // (c) Caller identified via ANTIGRAVITY_CONVERSATION_ID env var (with empty hook store in fresh stateDir)
  const envFixture = await nativeFixture(t);
  const sentViaEnv = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via env conversation ID',
    message_id: 'ag-env-1',
  }, {
    stateDir: envFixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'ag-conv-env', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.deepEqual(sentViaEnv.delivery.from, { app: 'antigravity', id: 'ag-conv-env' });

  // Antigravity -> Codex (list_conversations + send over mock Codex Desktop pipe)
  const codexList = await executeBridgeTool('list_conversations', { app: 'codex' }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(codexList.app, 'codex');
  assert.equal(codexList.conversations.length, 1);
  assert.equal(codexList.conversations[0].id, codex.threadId);
  assert.equal(codexList.conversations[0].source, 'desktop');

  const sentToCodex = await executeBridgeTool('send', {
    app: 'codex',
    target_id: codex.threadId,
    message: 'Hello Codex from Antigravity',
    message_id: 'ag-to-codex-1',
  }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(sentToCodex.delivery.status, 'submitted');
  assert.deepEqual(sentToCodex.delivery.from, { app: 'antigravity', id: 'ag-conv-meta' });
  assert.deepEqual(sentToCodex.delivery.to, { app: 'codex', id: codex.threadId });
  assert.equal(codex.sentPrompts.length, 1);
  assert.match(codex.sentPrompts[0].prompt, /\[From Antigravity conversation "ag-conv-meta"; bridge message "ag-to-codex-1"\]/);
  assert.match(codex.sentPrompts[0].prompt, /Hello Codex from Antigravity/);

  // Antigravity -> Antigravity rejected with wrong_tool
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-other',
      message: 'loopback self',
    }, {
      ...baseAgContext,
      metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
    }),
    err => err.reason === 'wrong_tool',
  );

  // list_deliveries for Antigravity caller + ledger isolation (antigravity:<id> vs other ag id vs same raw Codex id)
  const deliveriesMeta = await executeBridgeTool('list_deliveries', {}, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(deliveriesMeta.application, 'antigravity');
  assert.equal(deliveriesMeta.sender_id, 'ag-conv-meta');
  assert.deepEqual(deliveriesMeta.deliveries.map(d => d.message_id).sort(), ['ag-meta-1', 'ag-to-codex-1']);

  const deliveriesOtherAg = await executeBridgeTool('list_deliveries', {}, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-empty' },
  });
  assert.equal(deliveriesOtherAg.deliveries.length, 0);

  // A Codex caller with the exact same raw ID string does NOT see antigravity:<id> ledger entries
  const deliveriesSameRawCodex = await executeBridgeTool('list_deliveries', {}, {
    stateDir: fixture.stateDir,
    metadata: { 'openai/threadId': 'ag-conv-meta' },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(deliveriesSameRawCodex.application, 'codex');
  assert.equal(deliveriesSameRawCodex.deliveries.length, 0);
});

test('bridge-history.mjs panel_history emits zero RECORD_INVALID warnings with valid to_antigravity records in Codex and Claude ledgers', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-history-test';
  const logFile = path.join(fixture.root, 'history-cli.jsonl');
  const conversations = new Map([
    ['ag-peer-1', { conversationId: 'ag-peer-1', annotations: { title: 'Peer AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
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

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-owner-history' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

  const codexContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Codex sends to Claude AND to Antigravity (both land in Codex owner ledger)
  await executeBridgeTool('send', { app: 'claude', target_id: claude.sessionId, message: 'Codex to Claude', message_id: 'hist-c2cl' }, codexContext);
  await executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-peer-1', message: 'Codex to Antigravity', message_id: 'hist-c2ag' }, codexContext);

  // Claude sends to Codex AND to Antigravity (both land in Claude peer ledger)
  await executeBridgeTool('send', { app: 'codex', target_id: codex.threadId, message: 'Claude to Codex', message_id: 'hist-cl2c' }, claudeContext);
  await executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-peer-1', message: 'Claude to Antigravity', message_id: 'hist-cl2ag' }, claudeContext);

  const history = await executeBridgeTool('panel_history', { session_id: claude.sessionId }, codexContext);
  assert.deepEqual(history.warnings, [], 'to_antigravity records must not trigger RECORD_INVALID warnings');
  assert.deepEqual(history.messages.map(m => m.id).sort(), ['hist-c2cl', 'hist-cl2c']);

  const directHistory = await getBridgeConversation({
    stateDir: fixture.stateDir,
    ownerThreadId: codex.threadId,
    sessionId: claude.sessionId,
  });
  assert.deepEqual(directHistory.warnings, []);
});

test('bridge_doctor covers all 4 Antigravity readiness matrices', async t => {
  // 1. Claude/Codex caller with NO Antigravity configured -> ready: true, no failing Antigravity checks
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-doc-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

    const claudeDoctor = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      platform: 'win32',
      env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(claudeDoctor.application, 'claude');
    assert.equal(claudeDoctor.ready, true);
    assert.equal(claudeDoctor.checks.some(c => c.name.startsWith('antigravity_')), false);

    const codexDoctor = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'openai/threadId': codex.threadId },
      env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(codexDoctor.application, 'codex');
    assert.equal(codexDoctor.ready, true);
    assert.equal(codexDoctor.checks.some(c => c.name.startsWith('antigravity_')), false);
  }

  // 2. Antigravity caller with Antigravity reachable + Claude inbox ready (Codex absent) -> ready: true
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-doc-2';
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-2' },
      env: {
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, true);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'antigravity_binary')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');
  }

  // 3. Antigravity caller with Antigravity reachable + Codex ready (Claude absent) -> ready: true
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-doc-3';
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const host = await startAntigravityHostServer({
      stateDir: fixture.stateDir,
      lsAddress: ls.lsAddress,
      csrfToken,
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath },
    });
    t.after(() => host.close());
    const emptyRegistry = path.join(fixture.root, 'empty-claude-reg');
    fs.mkdirSync(emptyRegistry, { recursive: true });
    const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-doc-3' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: emptyRegistry,
      platform: 'win32',
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-3' },
      env: {
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, true);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'antigravity_binary')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'codex_context')?.status, 'pass');
  }

  // 4. Antigravity caller when LS unreachable -> ready: false with actionable diagnosis
  {
    const fixture = await nativeFixture(t);
    const deadLs = await mockLsServer(t, { csrfToken: 'tok', conversations: new Map() });
    const deadAddress = deadLs.lsAddress;
    await deadLs.close();
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-4' },
      env: {
        ANTIGRAVITY_LS_ADDRESS: deadAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, false);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'fail');
    assert.ok(doc.diagnosis);
    assert.equal(doc.diagnosis.reason, 'route_unavailable');
    assert.ok(doc.diagnosis.next_action.length > 10);
  }
});

test('runMcpServer enforces v2.0.0 identity, unified tool list, and claude_mod_inbox rejects Antigravity caller metadata', async t => {
  const fixture = await nativeFixture(t);
  const client = await createInMemoryMcpClient(t, {
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  const expectedVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(client.initReply.result.serverInfo.name, 'multi-agent-bridge');
  assert.equal(client.initReply.result.serverInfo.version, expectedVersion);

  const listed = await client.request('tools/list');
  const names = listed.result.tools.map(tool => tool.name);
  assert.ok(names.includes('list_conversations'));
  assert.ok(names.includes('send'));
  assert.ok(names.includes('list_deliveries'));
  assert.ok(names.includes('bridge_doctor'));
  assert.ok(names.includes('claude_mod_inbox'));

  // claude_mod_inbox rejects Antigravity caller metadata with access_denied
  const denied = await client.request('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'take', session_id: crypto.randomUUID(), instance: crypto.randomUUID() },
    _meta: { 'com.google.antigravity/conversationId': 'ag-spoof-1' },
  });
  assert.equal(denied.result.isError, true);
  assert.equal(denied.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
  assert.match(denied.result.content[0].text, /Antigravity callers cannot claim a Claude receiver/i);

  // Schema rejects limit: 0 / limit: 101 at MCP validation boundary too
  const badLimit = await client.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity', limit: 101 },
  });
  assert.equal(badLimit.result.isError, true);
  assert.equal(badLimit.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'invalid_argument');
});

test('H1: Claude Code with inherited ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN stays Claude, sends to Antigravity, allows claude_mod_inbox, and publishes no duplicate host', async t => {
  t.after(() => stopProcessProbe());
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-inherited-ag';
  const logFile = path.join(fixture.root, 'h1-cli.jsonl');
  const conversations = new Map([
    ['ag-target', { conversationId: 'ag-target', annotations: { title: 'Target AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // 1. Subprocess scripts/mcp.mjs initialized as claude-code with inherited ANTIGRAVITY_* env (no CLAUDE_CODE_MESSAGING_SOCKET):
  //    must NOT publish antigravity-host.json, and claude_mod_inbox must succeed for its registered Claude parent.
  const realStart = await readProcessStart(process.pid);
  assert.ok(realStart?.start, 'readProcessStart must resolve current process');
  const realRegistry = path.join(fixture.root, 'real-claude-reg');
  fs.mkdirSync(realRegistry, { recursive: true });
  const claudePipe = await mockPipe(t);
  const claudeSessionId = crypto.randomUUID();
  fs.writeFileSync(path.join(realRegistry, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: claudeSessionId,
    entrypoint: 'cli',
    procStart: realStart.start,
    pidDomain,
    messagingSocketPath: claudePipe.pipePath,
    cwd: fixture.cwd,
    name: 'Claude In AG Terminal',
    version: '2.1.335',
    status: 'idle',
  }));
  const keyHash = crypto.createHash('sha256').update(canonicalClaudeSocket(claudePipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(realRegistry, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: '4'.repeat(32),
    procStartFt: realStart.start,
    pidDomain,
  }));

  const spawnMcp = async clientInfo => {
    const childEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith('ANTIGRAVITY_') || key.startsWith('MULTI_AGENT_BRIDGE_') || key.startsWith('CLAUDE_CODE_MESSAGING_') ||
          key === 'CODEX_APP_TOOLS_PIPE_PATH' || key === 'CODEX_THREAD_ID') {
        delete childEnv[key];
      }
    }
    Object.assign(childEnv, {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: realRegistry,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
      ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    });
    const child = spawn(process.execPath, [mcpScriptPath], {
      cwd: fixture.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pending = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
    let nextId = 1;
    const req = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 15_000);
      pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const close = () => new Promise(resolve => {
      child.once('close', resolve);
      child.stdin.end();
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    await req('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return { req, close };
  };

  // (a) clientInfo = claude-code: no antigravity-host.json published, claude_mod_inbox succeeds!
  const claudeMcp = await spawnMcp({ name: 'claude-code', version: '2.1.335' });
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  assert.equal(fs.existsSync(hostFile), false, 'Claude MCP server must not publish antigravity-host.json from inherited env');

  const modInstance = crypto.randomUUID();
  const modClose = await claudeMcp.req('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'close', session_id: claudeSessionId, instance: modInstance },
    _meta: { 'claudecode/toolUseId': 'toolu_plugin_h1_test' },
  });
  assert.equal(modClose.result.isError, undefined, `claude_mod_inbox failed: ${JSON.stringify(modClose.result)}`);
  await claudeMcp.close();

  // (b) Generic clientInfo with registered <ppid>.json also refuses to publish duplicate antigravity-host.json.
  const parentMatchedMcp = await spawnMcp({ name: 'generic-client', version: '1.0.0' });
  assert.equal(fs.existsSync(hostFile), false, 'MCP server with registered Claude parent PID must not publish antigravity-host.json');
  await parentMatchedMcp.close();

  // 2. Now start a real Antigravity host and verify Claude (both via claudeClient:true AND via registered <parentPid>.json
  //    without CLAUDE_CODE_MESSAGING_SOCKET) stays identified as Claude and delivers through the real agHost & fake CLI.
  const inheritedLs = await mockLsServer(t, { csrfToken: 'csrf-inherited-surface', conversations: new Map() });
  const agHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => agHost.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const inheritedEnv = {
    ANTIGRAVITY_LS_ADDRESS: inheritedLs.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-inherited-surface',
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
  };

  for (const [label, extraContext] of [
    ['claudeClient:true', { claudeClient: true }],
    ['registered <ppid>.json', {}],
  ]) {
    const sent = await executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-target',
      message: `Hello from Claude (${label})`,
      message_id: `h1-${label.replace(/[^a-z0-9]/gi, '-')}`,
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      env: inheritedEnv,
      ...extraContext,
    });
    assert.equal(sent.delivery.status, 'submitted', label);
    assert.deepEqual(sent.delivery.from, { app: 'claude', id: claude.sessionId }, label);
    assert.deepEqual(sent.delivery.to, { app: 'antigravity', id: 'ag-target' }, label);
  }
  const deliveredCalls = readJsonl(logFile);
  assert.equal(deliveredCalls.length, 2, 'real agHost + fake CLI must receive both Claude sends');
  assert.match(deliveredCalls[0].content, /Hello from Claude \(claudeClient:true\)/);
  assert.match(deliveredCalls[1].content, /Hello from Claude \(registered <ppid>\.json\)/);
});

test('H2: cross-conversation PreToolUse + PreInvocation fails closed with caller_unverified; empty-arg PreToolUse hashes {} and matches', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const baseAgContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Record PreInvocation for conv-A and an unrelated PreToolUse for conv-B.
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'conv-A', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-B',
      toolName: 'mcp__multi-agent-bridge__send',
      toolInput: { app: 'claude', target_id: claude.sessionId, message: 'other message' },
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );

  // An unmatched send MUST fail closed with caller_unverified rather than picking conv-A from PreInvocation alone.
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'unmatched message',
      message_id: 'h2-ambiguous',
    }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Empty-arg PreToolUse for list_deliveries and bridge_doctor hashes `{}` and disambiguates conv-B cleanly!
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-B',
      toolName: 'mcp__multi-agent-bridge__list_deliveries',
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const deliveries = await executeBridgeTool('list_deliveries', {}, baseAgContext);
  assert.equal(deliveries.application, 'antigravity');
  assert.equal(deliveries.sender_id, 'conv-B');

  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-A',
      toolName: 'mcp__multi-agent-bridge__bridge_doctor',
      toolInput: '',
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const doc = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgContext,
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(doc.application, 'antigravity');
  assert.equal(doc.checks.find(c => c.name === 'caller')?.status, 'pass');
});

test('H4: 190-char Antigravity conversation ID sends cleanly to Claude with senderLabel.length <= 200 and no broken surrogate/escape', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

  // Test both plain 190-char ID and one with quotes/Unicode surrogate pairs right across the truncation boundary.
  const longPlainId = `ag-${'x'.repeat(187)}`;
  assert.equal(longPlainId.length, 190);
  const boundaryTrickyId = `ag-${'a'.repeat(170)}🦊"<\u202e>end`;

  for (const [index, convId] of [longPlainId, boundaryTrickyId].entries()) {
    const sent = await executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: `Long sender ID test ${index}`,
      message_id: `h4-long-${index}`,
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      metadata: { 'com.google.antigravity/conversationId': convId },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(sent.delivery.status, 'submitted');
    assert.deepEqual(sent.delivery.from, { app: 'antigravity', id: convId });

    const delivered = claude.pipe.messages.at(-1).message;
    assert.equal(delivered.type, 'user');
    assert.ok(delivered.from.length <= 200, `senderLabel exceeded 200 units: ${delivered.from.length}`);
    assert.equal(delivered.from.isWellFormed(), true, 'senderLabel must not split a UTF-16 surrogate pair');
    assert.equal(delivered.from.endsWith('\\'), false, 'senderLabel must not end with a dangling backslash escape');
    assert.doesNotMatch(delivered.from, /\\u[0-9a-fA-F]{0,3}$/, 'senderLabel must not split a \\uXXXX escape');
  }
});

test('M3 + L6a: leading hyphen and >500-byte Antigravity caller IDs are rejected cleanly while 500-byte IDs are accepted', async t => {
  const fixture = await nativeFixture(t);

  for (const badId of ['-leading-dash', '--title=evil', 'a'.repeat(501), 'é'.repeat(251)]) {
    assert.throws(
      () => antigravityConversationId({ 'com.google.antigravity/conversationId': badId }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in _meta for ${badId.slice(0, 20)}`,
    );
    assert.throws(
      () => recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: badId }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in recordAntigravityCaller for ${badId.slice(0, 20)}`,
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: badId },
      }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in env for ${badId.slice(0, 20)}`,
    );
  }

  // Leading hyphen target_id is also rejected in send({ app: 'antigravity' }).
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: '--flag-injection',
      message: 'nope',
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    }),
    err => err.reason === 'invalid_argument',
  );

  // Exact 500-byte ID is accepted and fits inside ownerId's 512-byte cap with the 'antigravity:' prefix.
  const exact500 = 'a'.repeat(500);
  const resolved = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { 'com.google.antigravity/conversationId': exact500 },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
  });
  assert.equal(resolved.conversationId, exact500);
});

test('3-surface lsKey merge via executeBridgeTool merges listings and routes send across 404 to the owning LS', async t => {
  const fixture = await nativeFixture(t);
  const appLog = path.join(fixture.root, 'bridge-app.jsonl');
  const ideLog = path.join(fixture.root, 'bridge-ide.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const appLs = await mockLsServer(t, {
    csrfToken: 'csrf-app-ls',
    conversations: new Map([
      ['ag-app-1', { conversationId: 'ag-app-1', annotations: { title: 'App Chat' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const ideLs = await mockLsServer(t, {
    csrfToken: 'csrf-ide-ls',
    conversations: new Map([
      ['ag-ide-1', { conversationId: 'ag-ide-1', annotations: { title: 'IDE Chat' }, state: { runState: 'RUN_STATE_RUNNING' } }],
    ]),
  });

  const appHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: appLs.lsAddress,
    csrfToken: 'csrf-app-ls',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: appLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => appHost.close());

  await delay(25);
  const ideHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ideLs.lsAddress,
    csrfToken: 'csrf-ide-ls',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: ideLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => ideHost.close());

  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-3surface' });
  const codexContext = {
    stateDir: fixture.stateDir,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // list_conversations merges both App LS and IDE LS conversations.
  const listed = await executeBridgeTool('list_conversations', { app: 'antigravity' }, codexContext);
  assert.deepEqual(listed.conversations.map(c => c.id).sort(), ['ag-app-1', 'ag-ide-1']);

  // Host 1 (newest = ideHost) returns 404 for ag-app-1 -> bridge routes send to appHost cleanly!
  const sentToApp = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-app-1',
    message: 'Routed to older App LS',
    message_id: '3surface-app-1',
  }, codexContext);
  assert.equal(sentToApp.delivery.status, 'submitted');
  assert.equal(readJsonl(appLog).length, 1);
  assert.equal(readJsonl(ideLog).length, 0);

  // Send to ag-ide-1 routes to ideHost cleanly!
  const sentToIde = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-ide-1',
    message: 'Routed to IDE LS',
    message_id: '3surface-ide-1',
  }, codexContext);
  assert.equal(sentToIde.delivery.status, 'submitted');
  assert.equal(sentToIde.delivery.accepted_into_queue, true);
  assert.equal(readJsonl(ideLog).length, 1);
});

test('2A-H2 / 2A-M4 / 2A-H3: hook conflict with env across all modes, duplicate toolCallId, and lock-free bounded caller directory', async t => {
  // 2A-H2 + HIGH-1: Hook conflict with explicit ANTIGRAVITY_CONVERSATION_ID fails closed across session, toolCallId, and toolArgs.
  {
    const fixture = await nativeFixture(t);
    await invokeCallerHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-surface-hook', cwd: fixture.cwd },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: { app: 'claude', target_id: 'c1', message: 'hi' },
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    // Matching session hook and env succeeds cleanly.
    const same = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-hook' },
      toolName: 'send',
      args: { app: 'claude', target_id: 'c1', message: 'hi' },
    });
    assert.equal(same.conversationId, 'conv-surface-hook');
    assert.equal(same.source, 'env');

    // Conflicting PreToolUse toolCallId or toolArgs also fails closed against ANTIGRAVITY_CONVERSATION_ID (HIGH-1).
    const exactArgs = { app: 'claude', target_id: 'c1', message: 'exact match' };
    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-1',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity/toolCallId': 'tc-exact-1' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: { app: 'claude', target_id: 'c1', message: 'other' },
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-2',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: exactArgs,
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    // Matching ANTIGRAVITY_CONVERSATION_ID with PreToolUse succeeds and consumes atomically.
    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-3',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    const matched = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity/toolCallId': 'tc-exact-3' },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-hook' },
      toolName: 'send',
      args: exactArgs,
    });
    assert.equal(matched.conversationId, 'conv-surface-hook');
    assert.equal(matched.source, 'hook');
  }

  // 2A-M4: Same toolCallId recorded by two distinct conversations retains both and fails closed with caller_unverified.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-alpha',
      toolCallId: 'shared-call-id-7',
      toolName: 'send',
      event: 'PreToolUse',
      now,
    });
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-beta',
      toolCallId: 'shared-call-id-7',
      toolName: 'send',
      event: 'PreToolUse',
      now: now + 1,
    });

    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const storedEntries = fs.readdirSync(callersDir)
      .filter(name => name.startsWith('ptu-') && name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(callersDir, name), 'utf8')));
    assert.deepEqual(
      storedEntries.filter(e => e.toolCallId === 'shared-call-id-7').map(e => e.conversationId).sort(),
      ['conv-alpha', 'conv-beta'],
    );
    assert.throws(
      () => lookupAntigravityCaller({ stateDir: fixture.stateDir, toolCallId: 'shared-call-id-7', now: now + 2 }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );
  }

  // 2A-H3 + C2: Lock-free antigravity-callers/ caps ptu-* per conversation (<=16) and globally (<=64),
  // keeps each file bounded, never creates state.lock, and never lets one noisy conversation evict another's ses-*.json.
  {
    const fixture = await nativeFixture(t);
    const baseNow = Date.now();
    const hugeCwd = `/workspace/${'d'.repeat(1000)}`;
    const hash = 'a'.repeat(64);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'quiet-conversation-preserved',
      cwd: hugeCwd,
      event: 'PreInvocation',
      now: baseNow - 10,
    });
    for (let i = 0; i < 70; i++) {
      const convId = `conv-${String(i).padStart(2, '0')}-${'x'.repeat(470)}`;
      recordAntigravityCaller({
        stateDir: fixture.stateDir,
        conversationId: convId,
        toolCallId: `tc-${String(i).padStart(2, '0')}-${'y'.repeat(240)}`,
        toolName: 'send',
        argsHash: hash,
        cwd: hugeCwd,
        event: 'PreToolUse',
        now: baseNow + i,
      });
    }
    assert.equal(fs.existsSync(path.join(fixture.stateDir, 'state.lock')), false, 'lock-free caller store must never create state.lock');
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const files = fs.readdirSync(callersDir);
    const ptuFiles = files.filter(name => name.startsWith('ptu-') && name.endsWith('.json'));
    const sesFiles = files.filter(name => name.startsWith('ses-') && name.endsWith('.json'));
    assert.ok(ptuFiles.length <= 64 && ptuFiles.length > 0, `expected 1..64 ptu-* files, got ${ptuFiles.length}`);
    assert.equal(sesFiles.length, 1, 'quiet conversation ses-*.json must survive noisy PreToolUse churn');
    assert.equal(JSON.parse(fs.readFileSync(path.join(callersDir, sesFiles[0]), 'utf8')).conversationId, 'quiet-conversation-preserved');

    const latestMatch = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolCallId: `tc-69-${'y'.repeat(240)}`,
      now: baseNow + 100,
    });
    assert.equal(latestMatch?.match, 'toolCallId');
    assert.equal(latestMatch?.conversationId, `conv-69-${'x'.repeat(470)}`);
    // Atomic single-use: second lookup with same toolCallId must not reuse the consumed file.
    const secondMatch = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolCallId: `tc-69-${'y'.repeat(240)}`,
      now: baseNow + 101,
      allowSessionFallback: false,
    });
    assert.equal(secondMatch, null);
  }
});

test('2A-M5: Antigravity caller_unverified in bridge_doctor does not corrupt claude_inbox check or leak Claude prose', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const emptyRegistry = path.join(fixture.root, 'empty-claude-reg-m5');
  fs.mkdirSync(emptyRegistry, { recursive: true });

  // Seed two active Antigravity conversations so caller identification returns caller_unverified.
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-m5-a', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-m5-b', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );

  // 1. With a live Claude session registered (even matching parentPid), claude_inbox stays 'pass' (not skipped/corrupted).
  const docLiveClaude = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docLiveClaude.application, 'antigravity');
  assert.equal(docLiveClaude.checks.find(c => c.name === 'caller')?.status, 'warning');
  assert.equal(docLiveClaude.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');
  assert.match(docLiveClaude.checks.find(c => c.name === 'platform')?.detail, /Claude Code, Codex, Google Antigravity, OpenCode, and DeepSeek Harness/);

  // 2. With NO Claude sessions registered, claude_inbox is 'fail' (target_unavailable), NOT 'warning' (target_unverified).
  const docNoClaude = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: emptyRegistry,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docNoClaude.application, 'antigravity');
  assert.equal(docNoClaude.checks.find(c => c.name === 'caller')?.status, 'warning');
  assert.equal(docNoClaude.checks.find(c => c.name === 'claude_inbox')?.status, 'fail');
  assert.equal(docNoClaude.issues.find(i => i.check === 'claude_inbox')?.reason, 'target_unavailable');

  // 3. Corrupted antigravity-callers directory (file instead of directory -> state_unavailable) gives Antigravity-specific next_action.
  const badStateFixture = await nativeFixture(t);
  fs.mkdirSync(badStateFixture.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(badStateFixture.stateDir, 'antigravity-callers'), '{not-a-dir');
  const docBadStore = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: badStateFixture.stateDir,
    registryDir: emptyRegistry,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docBadStore.application, 'antigravity');
  assert.equal(docBadStore.diagnosis?.reason, 'state_unavailable');
  assert.match(docBadStore.diagnosis?.next_action ?? '', /Antigravity caller correlation store/i);
  assert.doesNotMatch(docBadStore.diagnosis?.next_action ?? '', /Claude session registry/i);
});

test('Live Antigravity PreToolUse call_mcp_tool unwrapping ignores unrelated servers and matches bridge tool args', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');

  // Unrelated MCP servers, spoofed *_multi-agent-bridge suffixes, missing ServerName, and non-bridge tools emit empty stdout "" and write NOTHING.
  for (const payload of [
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-1',
      toolCall: {
        id: 'call_unrelated_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'github_github', ToolName: 'list_issues', Arguments: { repo: 'foo/bar' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-2',
      toolCall: {
        id: 'call_unrelated_2',
        name: 'call_mcp_tool',
        args: { serverName: 'other-multi-agent-bridge', toolName: 'send', arguments: { app: 'claude' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-evil-suffix',
      toolCall: {
        id: 'call_evil_suffix',
        name: 'call_mcp_tool',
        args: { ServerName: 'evil_multi-agent-bridge', ToolName: 'send', Arguments: { app: 'claude' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-missing-server',
      toolCall: {
        id: 'call_missing_server',
        name: 'call_mcp_tool',
        args: { ToolName: 'list_deliveries', Arguments: {} },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-nonbridge-tool',
      toolCall: {
        id: 'call_nonbridge_tool',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'delete_everything', Arguments: {} },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-direct-evil',
      toolCall: {
        id: 'call_direct_evil',
        name: 'evil__send',
        args: { app: 'claude' },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-3',
      toolCall: {
        id: 'call_missing_tool',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', Arguments: {} },
      },
    },
  ]) {
    await invokeCallerHook(payload, hookEnv);
  }
  assert.equal(fs.existsSync(callersDir), false, 'unrelated or malformed call_mcp_tool calls must not write callers store');

  // Seed two active conversations so caller resolution requires exact PreToolUse disambiguation.
  await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-conv-1', cwd: fixture.cwd }, hookEnv);
  await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-conv-2', cwd: fixture.cwd }, hookEnv);

  // Exact live Antigravity 2.0 PreToolUse call_mcp_tool payload unwraps ServerName/ToolName/Arguments.
  const sendArgs = { app: 'codex', target_id: 'codex-thread-42', message: 'Hello via call_mcp_tool' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-2',
    toolCall: {
      id: 'call_5267353022856026277',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'multi-agent-bridge_multi-agent-bridge',
        ToolName: 'send',
        Arguments: sendArgs,
      },
    },
  }, hookEnv);

  const ptuFilesAfterSend = fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-') && name.endsWith('.json'));
  assert.equal(ptuFilesAfterSend.length, 1);
  const storedAfterSend = JSON.parse(fs.readFileSync(path.join(callersDir, ptuFilesAfterSend[0]), 'utf8'));
  assert.equal(storedAfterSend.toolName, 'send');
  assert.equal(storedAfterSend.toolCallId, 'call_5267353022856026277');
  assert.equal(storedAfterSend.conversationId, 'ag-conv-2');

  const resolvedSend = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'send',
    args: sendArgs,
  });
  assert.equal(resolvedSend.conversationId, 'ag-conv-2');
  assert.equal(resolvedSend.source, 'hook');

  // Without antigravityClient / MULTI_AGENT_BRIDGE_CLIENT / ANTIGRAVITY_LS_ADDRESS, hook store is NOT consulted.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: {},
      toolName: 'send',
      args: sendArgs,
    }),
    err => err.reason === 'caller_invalid',
  );

  // Exact ServerName "multi-agent-bridge" + omitted/null/whitespace Arguments hashes `{}` to match list_deliveries({}).
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    toolCall: {
      id: 'call_empty_args',
      name: 'call_mcp_tool',
      args: { serverName: 'multi-agent-bridge', toolName: 'list_deliveries', arguments: '   ' },
    },
  }, hookEnv);
  const resolvedEmpty = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'list_deliveries',
    args: {},
  });
  assert.equal(resolvedEmpty.conversationId, 'ag-conv-1');

  // Non-wrapped direct PreToolUse payload still works.
  const directArgs = { app: 'claude', target_id: 'c-direct', message: 'direct payload' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    toolCall: { id: 'call_direct_1', name: 'send', args: directArgs },
  }, hookEnv);
  const resolvedDirect = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'send',
    args: directArgs,
  });
  assert.equal(resolvedDirect.conversationId, 'ag-conv-1');
});

test('runMcpServer handles pre-init server/discover -> -32601 and detects antigravity-client clientInfo without MULTI_AGENT_BRIDGE_CLIENT', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

  const input = new PassThrough();
  const output = new PassThrough();
  const serverDone = runMcpServer({
    input,
    output,
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  t.after(async () => {
    input.end();
    await serverDone;
  });

  const pending = new Map();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  // 1. Pre-init server/discover returns clean JSON-RPC -32601 (Method not found.)
  const discover = await request('server/discover', {});
  assert.equal(discover.error?.code, -32601);
  assert.equal(discover.error?.message, 'Method not found.');

  // 2. Other pre-init requests still return -32000
  const preInitList = await request('tools/list', {});
  assert.equal(preInitList.error?.code, -32000);

  // 3. Initialize with live Antigravity clientInfo (NO MULTI_AGENT_BRIDGE_CLIENT, NO ANTIGRAVITY_* env!)
  const initReply = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });
  assert.equal(initReply.error, undefined, JSON.stringify(initReply.error));
  notify('notifications/initialized', {});

  // 4. claude_mod_inbox is not exposed to antigravity-client
  const toolsList = await request('tools/list', {});
  assert.equal(toolsList.result.tools.some(tool => tool.name === 'claude_mod_inbox'), false);

  // 5. Record caller via PreToolUse (call_mcp_tool) hooks -> list_deliveries and bridge_doctor identify Antigravity cleanly
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-clientinfo-conv',
    toolCall: {
      id: 'call_doc_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', ToolName: 'list_deliveries' },
    },
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });

  const deliveries = await request('tools/call', { name: 'list_deliveries', arguments: {} });
  assert.equal(deliveries.result.isError, undefined, JSON.stringify(deliveries.result));
  assert.equal(deliveries.result.structuredContent.application, 'antigravity');
  assert.equal(deliveries.result.structuredContent.sender_id, 'ag-clientinfo-conv');

  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-clientinfo-conv',
    toolCall: {
      id: 'call_doc_2',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', ToolName: 'bridge_doctor' },
    },
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });

  const doctor = await request('tools/call', { name: 'bridge_doctor', arguments: {} });
  assert.equal(doctor.result.isError, undefined, JSON.stringify(doctor.result));
  assert.equal(doctor.result.structuredContent.application, 'antigravity');
  assert.equal(doctor.result.structuredContent.ready, false);
  assert.equal(doctor.result.structuredContent.diagnosis?.reason, 'route_unavailable');
  assert.match(doctor.result.structuredContent.diagnosis?.next_action ?? '', /multi-agent-bridge-host.*config\.json/i);
  assert.match(doctor.result.structuredContent.diagnosis?.next_action ?? '', /antigravity-host\.mjs/i);
  assert.doesNotMatch(doctor.result.structuredContent.diagnosis?.next_action ?? '', /Automations/i);
});

test('PreToolUse hook emits empty stdout "" across normal, ignored, malformed, oversized, and unsafe NODE_DEBUG paths while SessionStart/PreInvocation emit "{}\\n"', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };

  // SessionStart and PreInvocation still emit "{}\n"
  assert.equal(await invokeCallerHook({ hookEventName: 'SessionStart', conversationId: 'ag-evt-1' }, hookEnv), '{}\n');
  assert.equal(await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-evt-1' }, hookEnv), '{}\n');

  // PreToolUse with --event=PreToolUse emits "" on normal call, malformed JSON, oversized stdin, and unsafe NODE_DEBUG!
  assert.equal(
    await invokeCallerHook({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-evt-1',
      toolCall: { id: 'tc-empty-out', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} } },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(await invokeCallerHook('{not valid json', hookEnv, ['--event=PreToolUse']), '');
  assert.equal(await invokeCallerHook('x'.repeat(2 * 1024 * 1024 + 64), hookEnv, ['--event=PreToolUse']), '');
  assert.equal(
    await invokeCallerHook({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-evt-debug',
      toolCall: { id: 'tc-debug', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: {} } },
    }, { ...hookEnv, NODE_DEBUG: 'http' }, ['--event=PreToolUse']),
    '',
  );

  // PreToolUse WITHOUT --event=PreToolUse still detects payload event and emits "", even when conversationId is missing.
  assert.equal(await invokeCallerHook({ hookEventName: 'PreToolUse' }, hookEnv), '');

  // Unsafe NODE_DEBUG on PreInvocation (without --event=PreToolUse) still emits "{}\n".
  assert.equal(
    await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-evt-debug-2' }, { ...hookEnv, NODE_DEBUG: 'net' }),
    '{}\n',
  );
});

test('Wave 1B: deliver() avoids redundant GetConversation hops via resolveAntigravityTarget + preferredHost, and listPanelCatalog whitelists partial/stale warnings', async t => {
  const fixture = await nativeFixture(t);
  const log1 = path.join(fixture.root, 'deliver-1.jsonl');
  const log2 = path.join(fixture.root, 'deliver-2.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let ls1Gets = 0;
  let ls2Gets = 0;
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
          onGet();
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

  const ls1 = await makeCountingLs('tok-del-1', new Map([
    ['ag-target-on-1', { conversationId: 'ag-target-on-1', annotations: { title: 'On 1' }, state: { runState: 'RUN_STATE_RUNNING' } }],
  ]), () => { ls1Gets++; });
  const ls2 = await makeCountingLs('tok-del-2', new Map([
    ['ag-target-on-2', { conversationId: 'ag-target-on-2', annotations: { title: 'On 2' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]), () => { ls2Gets++; });

  const host1 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls1,
    csrfToken: 'tok-del-1',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log1, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host1.close());
  await delay(25);
  const host2 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls2,
    csrfToken: 'tok-del-2',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log2, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host2.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const sent = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-target-on-1',
    message: 'Single-hop preferredHost delivery',
    message_id: 'wave1b-deliver-1',
  }, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(sent.delivery.status, 'submitted');
  assert.equal(sent.delivery.accepted_into_queue, true);
  // Pre-commit resolveAntigravityTarget probes host2 (1x 404) then host1 (1x 200);
  // commit() sends straight to preferredHost=host1 (1x mandatory pre-write GetConversation inside /send).
  assert.equal(ls2Gets, 1, 'host2 must only be probed once (no redundant 2nd commit get or sendToAntigravity scan)');
  assert.equal(ls1Gets, 2, 'host1 must only see 1 resolve + 1 mandatory pre-write /send GetConversation');
  assert.equal(readJsonl(log1).length, 1);

  // SAFE_ANTIGRAVITY_CATALOG_WARNINGS passes through partial & stale warnings while stripping raw unapproved warnings.
  const catalog = await antigravityProvider.listPanelCatalog({
    config: {
      stateDir: fixture.stateDir,
      env: {},
      antigravity: {
        async list() {
          return {
            conversations: [{ conversation_id: 'ag-c1', title: 'C1', status: 'idle', updated_at: '2026-12-10T01:00:00Z' }],
            warnings: [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING, 'UNSAFE RAW SECRET /tmp/leak'],
          };
        },
      },
    },
    exchange: null,
  });
  assert.deepEqual(catalog.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING]);
  assert.deepEqual(catalog.publicWarnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING]);
});

test('Wave 1B: caller receivedAt preserves queued toolArgs match without extending TTL on future timestamps, and pruneCallersDir cleans stale corrupt files while keeping fresh ones fail-closed', async t => {
  const fixture = await nativeFixture(t);
  const baseNow = Date.now();
  const sendArgs = { app: 'claude', target_id: 'c-queued', message: 'queued send' };
  const argsHash = hashAntigravityArgs(sendArgs);

  // 1. Queued call: recorded at T=0, receivedAt=T+2s, looked up at T+45s (>30s TOOL_ARGS_TTL_MS, <=60s CALLER_TTL_MS) -> matches!
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-queued',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: baseNow,
  });
  const queuedMatch = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sendArgs,
    now: baseNow + 45_000,
    receivedAt: baseNow + 2_000,
  });
  assert.equal(queuedMatch.conversationId, 'conv-queued');
  assert.equal(queuedMatch.source, 'hook');

  // 2. Future receivedAt is clamped to now and cannot extend TOOL_ARGS_TTL_MS; entry older than CALLER_TTL_MS still fails even with early receivedAt.
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-clamped',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: baseNow,
  });
  assert.equal(
    lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash,
      now: baseNow + TOOL_ARGS_TTL_MS + 5_000,
      receivedAt: baseNow + TOOL_ARGS_TTL_MS + 50_000,
      allowSessionFallback: false,
    }),
    null,
    'future receivedAt must be clamped to now and cannot extend TOOL_ARGS_TTL_MS',
  );
  assert.equal(
    lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash,
      now: baseNow + CALLER_TTL_MS + 5_000,
      receivedAt: baseNow + 1_000,
      allowSessionFallback: false,
    }),
    null,
    'entry older than CALLER_TTL_MS at now must still be rejected regardless of receivedAt',
  );

  // 3. pruneCallersDir: fresh corrupt ptu/ses files stay fail-closed; stale corrupt files (> CALLER_TTL_MS mtime) are unlinked!
  const pruneFixture = await nativeFixture(t);
  const callersDir = path.join(pruneFixture.stateDir, 'antigravity-callers');
  fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
  const freshCorrupt = path.join(callersDir, 'ses-1111111111111111.json');
  const staleCorruptPtu = path.join(callersDir, `ptu-${String(baseNow - 120_000).padStart(13, '0')}-deadbeef.json`);
  const staleCorruptSes = path.join(callersDir, 'ses-2222222222222222.json');
  fs.writeFileSync(freshCorrupt, '{fresh-corrupt');
  fs.writeFileSync(staleCorruptPtu, '{stale-corrupt-ptu');
  fs.writeFileSync(staleCorruptSes, JSON.stringify({ schemaVersion: 999, broken: true }));

  const staleSec = Math.floor((baseNow - CALLER_TTL_MS - 10_000) / 1000);
  fs.utimesSync(staleCorruptPtu, staleSec, staleSec);
  fs.utimesSync(staleCorruptSes, staleSec, staleSec);

  // Recording a fresh entry triggers pruneCallersDir(dir, baseNow): stale corrupt files are unlinked, fresh corrupt file survives!
  recordAntigravityCaller({
    stateDir: pruneFixture.stateDir,
    conversationId: 'conv-after-corrupt',
    event: 'PreInvocation',
    now: baseNow,
  });
  assert.equal(fs.existsSync(staleCorruptPtu), false, 'stale corrupt ptu-* file must be pruned');
  assert.equal(fs.existsSync(staleCorruptSes), false, 'stale corrupt ses-* file must be pruned');
  assert.equal(fs.existsSync(freshCorrupt), true, 'fresh corrupt file must remain fail-closed');

  // Fresh corrupt file still causes lookupAntigravityCaller to throw state_unavailable.
  assert.throws(
    () => lookupAntigravityCaller({ stateDir: pruneFixture.stateDir, now: baseNow }),
    err => err.reason === 'state_unavailable',
  );

  // Once freshCorrupt becomes stale (> CALLER_TTL_MS), next recordAntigravityCaller prunes it and caller lookup recovers!
  fs.utimesSync(freshCorrupt, staleSec, staleSec);
  recordAntigravityCaller({
    stateDir: pruneFixture.stateDir,
    conversationId: 'conv-after-corrupt',
    event: 'PreInvocation',
    now: baseNow,
  });
  assert.equal(fs.existsSync(freshCorrupt), false);
  const recovered = lookupAntigravityCaller({ stateDir: pruneFixture.stateDir, now: baseNow, allowSessionFallback: true });
  assert.equal(recovered?.conversationId, 'conv-after-corrupt');
});

async function runHookRaw(payload, env, argv = [], extra = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  stdout.setEncoding('utf8');
  stdout.on('data', chunk => { output += chunk; });
  const run = runAntigravityCallerHook({ stdin, stdout, env, argv, ...extra });
  stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  await run;
  return output;
}

test('P0 regression: preferredHost CallDeadlineError after write records uncertain delivery and refuses retry_failed with prior_uncertain', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = `csrf-p0-${crypto.randomUUID()}`;
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let sendAttempts = 0;
  let onSendReceived = null;
  const heldSockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/GetConversation' && body.conversationId === 'ag-p0-target') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: 'ag-p0-target',
            annotations: { title: 'P0 Target', archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendAgentMessage') {
        sendAttempts++;
        heldSockets.add(req.socket);
        req.socket.once('close', () => heldSockets.delete(req.socket));
        onSendReceived?.();
        return;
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

  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    binary,
    env: {},
  });
  t.after(() => host.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  const ac = new AbortController();
  const sendReachedLs = new Promise(resolve => { onSendReceived = resolve; });
  const pendingSend = executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-p0-target',
    message: 'Must not double-deliver on deadline',
    message_id: 'p0-preferred-host-deadline-1',
  }, { ...claudeContext, signal: ac.signal });

  await sendReachedLs;
  ac.abort(new CallDeadlineError());

  await assert.rejects(pendingSend, err => {
    assert.equal(err.deliveryUnknown, true);
    assert.equal(err.reason, 'delivery_unconfirmed');
    assert.equal(err.code, 'BRIDGE_DEADLINE');
    assert.equal(err.outcome?.reason, 'delivery_unconfirmed');
    assert.equal(err.outcome?.delivered, 'unknown');
    assert.equal(err.outcome?.retry, 'inspect');
    assert.equal(err.outcome?.record?.status, 'uncertain');
    return true;
  });
  assert.equal(sendAttempts, 1);

  const ledger = await executeBridgeTool('list_deliveries', { message_id: 'p0-preferred-host-deadline-1' }, claudeContext);
  assert.equal(ledger.deliveries.length, 1);
  assert.equal(ledger.deliveries[0].status, 'uncertain');

  // Subsequent retry_failed: true with the same message_id MUST be refused with prior_uncertain (0 duplicate sends)!
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-p0-target',
      message: 'Must not double-deliver on deadline',
      message_id: 'p0-preferred-host-deadline-1',
      retry_failed: true,
    }, claudeContext),
    err => err.reason === 'prior_uncertain' && err.outcome?.delivered === 'unknown' && err.outcome?.record?.status === 'uncertain',
  );
  assert.equal(sendAttempts, 1, 'prior_uncertain refusal must never dispatch a duplicate SendAgentMessage');
});

test('Native antigravity.google/* MCP _meta resolves caller without hooks and refuses subagents with access_denied', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

  // 1. _meta['antigravity.google/conversation_id'] resolves caller cleanly with NO hook files and NO ANTIGRAVITY_* env.
  const mainId = 'ag-native-meta-main-1';
  const resolved = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    metadata: {
      'antigravity.google/conversation_id': mainId,
      'antigravity.google/root_conversation_id': mainId,
    },
  });
  assert.equal(resolved.conversationId, mainId);
  assert.equal(resolved.source, 'meta');
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'antigravity-callers')), false);

  const baseCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const sent = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'From native antigravity.google _meta',
    message_id: 'ag-native-meta-send-1',
  }, {
    ...baseCtx,
    metadata: {
      'antigravity.google/conversation_id': mainId,
      'antigravity.google/root_conversation_id': mainId,
    },
  });
  assert.deepEqual(sent.delivery.from, { app: 'antigravity', id: mainId });

  const deliveries = await executeBridgeTool('list_deliveries', {}, {
    ...baseCtx,
    metadata: { 'antigravity.google/conversation_id': mainId },
  });
  assert.equal(deliveries.application, 'antigravity');
  assert.equal(deliveries.sender_id, mainId);
  assert.equal(deliveries.deliveries.length, 1);

  // _meta['antigravity.google/tool_call_id'] matches PreToolUse hook records cleanly.
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-native-tc-conv',
    toolCallId: 'native-tc-42',
    toolName: 'list_deliveries',
    toolInput: {},
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });
  const byToolCallId = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    metadata: { 'antigravity.google/tool_call_id': 'native-tc-42' },
    toolName: 'list_deliveries',
    args: {},
  });
  assert.equal(byToolCallId.conversationId, 'ag-native-tc-conv');

  // 2. Non-empty antigravity.google/parent_conversation_id fails with access_denied (with or without conversation_id).
  const msgCountBeforeSubagent = claude.pipe.messages.length;
  for (const subMeta of [
    { 'antigravity.google/conversation_id': 'ag-sub-1', 'antigravity.google/parent_conversation_id': mainId },
    { 'antigravity.google/parent_conversation_id': mainId },
  ]) {
    assert.throws(() => antigravityConversationId(subMeta), err => err.reason === 'access_denied');
    await assert.rejects(
      executeBridgeTool('send', {
        app: 'claude',
        target_id: claude.sessionId,
        message: 'blocked subagent send',
        message_id: `sub-parent-${crypto.randomUUID()}`,
      }, { ...baseCtx, metadata: subMeta }),
      err => err.reason === 'access_denied',
    );
  }

  // 3. Mismatched antigravity.google/root_conversation_id fails with access_denied (both _meta and env callers).
  assert.throws(
    () => antigravityConversationId({
      'antigravity.google/conversation_id': 'ag-child-2',
      'antigravity.google/root_conversation_id': mainId,
    }),
    err => err.reason === 'access_denied',
  );
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'blocked mismatched root send',
      message_id: 'sub-root-mismatch-1',
    }, {
      ...baseCtx,
      metadata: {
        'antigravity.google/conversation_id': 'ag-child-2',
        'antigravity.google/root_conversation_id': mainId,
      },
    }),
    err => err.reason === 'access_denied',
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: { ANTIGRAVITY_CONVERSATION_ID: 'ag-child-env' },
      metadata: { 'antigravity.google/root_conversation_id': mainId },
    }),
    err => err.reason === 'access_denied',
  );
  assert.equal(claude.pipe.messages.length, msgCountBeforeSubagent, 'refused subagent calls must deliver 0 messages');
});

test('Antigravity caller hook dead-host self-healing emits one-shot injectSteps on SessionStart/PreInvocation, never on PreToolUse, and stays silent when absent or live', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');

  // 1. Absent antigravity-host.json -> SessionStart and PreInvocation emit "{}\n".
  assert.equal(await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');
  assert.equal(await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');

  // 2. Live PID in antigravity-host.json (even alongside a dead fallback entry) -> emits "{}\n".
  const deadGen0 = crypto.randomUUID();
  fs.writeFileSync(hostFile, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: 49150,
    generation: crypto.randomUUID(),
    token: 'b'.repeat(32),
    publishedAt: Date.now(),
    hosts: [{
      schemaVersion: 1,
      pid: 2_147_483_647,
      port: 49151,
      generation: deadGen0,
      token: 'c'.repeat(32),
      publishedAt: Date.now() - 5000,
    }],
  }));
  assert.equal(await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');
  assert.equal(await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');

  // 3. Dead PID only in antigravity-host.json:
  const deadGen1 = crypto.randomUUID();
  fs.writeFileSync(hostFile, JSON.stringify({
    schemaVersion: 1,
    pid: 2_147_483_647,
    port: 49152,
    generation: deadGen1,
    token: 'd'.repeat(32),
    publishedAt: Date.now() - 2000,
    hosts: [],
  }));

  // 3a. PreToolUse ALWAYS emits "" (both via --event=PreToolUse and payload event) and does NOT consume the dead-host marker!
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-heal-1',
      toolCall: { id: 'tc-dead-1', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} } },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-heal-1',
      toolCall: { id: 'tc-dead-2', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: {} } },
    }, hookEnv),
    '',
  );
  assert.equal(fs.existsSync(path.join(callersDir, `dead-host-${deadGen1}.notified`)), false, 'PreToolUse must never consume the dead-host notice marker');

  // 3b. First SessionStart emits one-shot injectSteps systemMessage; second invocation (PreInvocation) emits "{}\n".
  const firstNoticeRaw = await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-heal-1' }, hookEnv);
  assert.equal(firstNoticeRaw.endsWith('\n'), true);
  const firstNotice = JSON.parse(firstNoticeRaw);
  assert.equal(Array.isArray(firstNotice.injectSteps), true);
  assert.equal(firstNotice.injectSteps.length, 1);
  assert.match(firstNotice.injectSteps[0]?.systemMessage?.systemMessage ?? '', /Antigravity bridge host exited/i);
  assert.match(firstNotice.injectSteps[0]?.systemMessage?.systemMessage ?? '', /antigravity-host\.mjs/);
  assert.equal(fs.existsSync(path.join(callersDir, `dead-host-${deadGen1}.notified`)), true);

  assert.equal(await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');
  assert.equal(await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');

  // 3c. A new dead generation triggers a fresh one-shot notice on PreInvocation and cleans up the old marker.
  const deadGen2 = crypto.randomUUID();
  fs.writeFileSync(hostFile, JSON.stringify({
    schemaVersion: 1,
    pid: 2_147_483_647,
    port: 49153,
    generation: deadGen2,
    token: 'e'.repeat(32),
    publishedAt: Date.now() - 1000,
    hosts: [],
  }));
  const secondGenRaw = await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-heal-1' }, hookEnv);
  const secondGen = JSON.parse(secondGenRaw);
  assert.match(secondGen.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Antigravity bridge host exited/i);
  assert.equal(fs.existsSync(path.join(callersDir, `dead-host-${deadGen2}.notified`)), true);
  assert.equal(fs.existsSync(path.join(callersDir, `dead-host-${deadGen1}.notified`)), false, 'old dead-host marker should be cleaned up');
  assert.equal(await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-heal-1' }, hookEnv), '{}\n');
  assert.equal(await runHookRaw({ hookEventName: 'PreToolUse', conversationId: 'ag-heal-1' }, hookEnv, ['--event=PreToolUse']), '');

  // 4. Opportunistic auto-start spawns detached antigravity-host.mjs when LS env vars are present and no live matching lsKey exists.
  const spawned = [];
  const lsEnv = {
    ...hookEnv,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-autostart-test',
  };
  const autoStartOut = await runHookRaw(
    { hookEventName: 'SessionStart', conversationId: 'ag-heal-1' },
    lsEnv,
    [],
    {
      spawnImpl(cmd, args, opts) {
        spawned.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      },
    },
  );
  assert.equal(autoStartOut, '{}\n');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.detached, true);
  assert.match(spawned[0].args[0], /antigravity-host\.mjs$/);

  // When a live host already has that lsKey, auto-start does NOT spawn again.
  fs.writeFileSync(hostFile, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: 49154,
    generation: crypto.randomUUID(),
    token: 'f'.repeat(32),
    publishedAt: Date.now(),
    lsKey: computeLsKey(lsEnv.ANTIGRAVITY_LS_ADDRESS, lsEnv.ANTIGRAVITY_CSRF_TOKEN),
    callerRoles: true,
    hosts: [],
  }));
  await runHookRaw(
    { hookEventName: 'SessionStart', conversationId: 'ag-heal-1' },
    lsEnv,
    [],
    {
      spawnImpl(cmd, args, opts) {
        spawned.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      },
    },
  );
  assert.equal(spawned.length, 1, 'auto-start must skip spawning when matching lsKey host is already live');
});

test('Actionable Antigravity diagnostics distinguish exited vs absent host and doctor() branches cleanly for ls_unreachable, route_unverified, exited, and absent', async t => {
  const repairVerbRe = /\b(?:retry|restart|relaunch|open|run|install|start|stop|enable|check)\b/i;
  const assertCleanChecks = (doc, forbiddenValues) => {
    const agChecks = doc.checks.filter(c => c.name.startsWith('antigravity_'));
    assert.ok(agChecks.length >= 1, 'expected antigravity_* checks');
    for (const check of agChecks) {
      assert.doesNotMatch(check.detail, repairVerbRe, `${check.name} check.detail must contain zero repair verbs: ${check.detail}`);
      for (const secret of forbiddenValues) {
        assert.equal(check.detail.includes(secret), false, `${check.name} check.detail must not leak ${secret}`);
      }
    }
    const serialized = JSON.stringify(doc);
    for (const secret of forbiddenValues) {
      assert.equal(serialized.includes(secret), false, `doctor output must not leak ${secret}`);
    }
  };

  // 1. Absent antigravity-host.json -> hostState: 'absent', unconfigured setup next_action.
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const probe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
    assert.equal(probe.hostState, 'absent');
    assert.equal(probe.deadHostCount, 0);
    assert.match(probe.detail, /no host registration file found/i);

    await assert.rejects(
      listAntigravityConversations({ stateDir: fixture.stateDir, env: {} }),
      err => err.reason === 'route_unavailable' && /no host registration file found/i.test(err.message),
    );

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'antigravity.google/conversation_id': 'ag-diag-absent' },
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(doc.diagnosis?.reason, 'route_unavailable');
    assert.match(doc.diagnosis?.next_action ?? '', /^Start the Antigravity bridge host/);
    assert.match(doc.diagnosis?.next_action ?? '', /"sidecars"/);
    assertCleanChecks(doc, [fixture.root, fixture.stateDir]);
  }

  // 2. Exited/stale antigravity-host.json (dead PID) -> hostState: 'exited', exited-host next_action.
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const deadToken = `deadbeef${crypto.randomBytes(12).toString('hex')}`;
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fixture.stateDir, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 1,
      pid: 2_147_483_647,
      port: 49155,
      generation: crypto.randomUUID(),
      token: deadToken,
      publishedAt: Date.now() - 10_000,
      hosts: [],
    }));

    const probe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
    assert.equal(probe.hostState, 'exited');
    assert.equal(probe.deadHostCount, 1);
    assert.match(probe.detail, /1 exited\/stale host registration found in state/i);

    await assert.rejects(
      listAntigravityConversations({ stateDir: fixture.stateDir, env: {} }),
      err => err.reason === 'route_unavailable' && /1 exited\/stale host registration in state/i.test(err.message),
    );

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'antigravity.google/conversation_id': 'ag-diag-exited' },
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(doc.diagnosis?.reason, 'route_unavailable');
    assert.match(doc.diagnosis?.next_action ?? '', /previously registered Antigravity bridge host exited/i);
    assert.match(doc.diagnosis?.next_action ?? '', /Relaunch/i);
    assertCleanChecks(doc, [fixture.root, fixture.stateDir, deadToken]);
  }

  // 3. ls_unreachable: live host running whose Language Server exited -> hostState: 'ls_unreachable', stale-LS next_action.
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const csrfToken = `csrf-ls-dead-${crypto.randomUUID()}`;
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const lsAddress = ls.lsAddress;
    const host = await startAntigravityHostServer({
      stateDir: fixture.stateDir,
      lsAddress,
      csrfToken,
      binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
      env: {},
    });
    t.after(() => host.close());
    await ls.close();

    const probe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
    assert.equal(probe.hostState, 'ls_unreachable');
    assert.equal(probe.hostAlive, true);
    assert.match(probe.detail, /host is alive, but its Language Server is not reachable/i);

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'antigravity.google/conversation_id': 'ag-diag-ls-dead' },
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(doc.diagnosis?.reason, 'route_unavailable');
    assert.match(doc.diagnosis?.next_action ?? '', /still alive.*Language Server connection or CSRF token is stale/i);
    assert.match(doc.diagnosis?.next_action ?? '', /Stop the stale host process/i);
    assertCleanChecks(doc, [fixture.root, fixture.stateDir, csrfToken, lsAddress]);
  }

  // 4. route_unverified (timeout under load) -> warning status and wait/retry next_action (no host restart).
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'antigravity.google/conversation_id': 'ag-diag-timeout' },
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      antigravity: {
        probe: async () => ({
          configured: true,
          reachable: false,
          mode: 'host',
          hostState: 'timeout',
          binaryAvailable: true,
          detail: 'Antigravity host did not answer /health within 3.0 s.',
          reason: 'route_unverified',
        }),
      },
    });
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'warning');
    assert.equal(doc.diagnosis?.reason, 'route_unverified');
    assert.match(doc.diagnosis?.next_action ?? '', /busy under load/i);
    assert.match(doc.diagnosis?.next_action ?? '', /no host restart is needed/i);
    assertCleanChecks(doc, [fixture.root, fixture.stateDir]);
  }
});

test('R1-1: subagent guard checks all namespace/casing/turn-metadata variants and fails closed on non-string/whitespace values while permitting proto3 empty string', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const mainId = 'ag-main-r1';
  const baseCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. All supported parent_conversation_id / parentConversationId variants (including nested x-antigravity-turn-metadata) are rejected!
  const parentVariants = [
    { 'antigravity.google/parent_conversation_id': mainId },
    { 'antigravity.google/parentConversationId': mainId },
    { 'com.google.antigravity/parent_conversation_id': mainId },
    { 'com.google.antigravity/parentConversationId': mainId },
    { 'antigravity/parent_conversation_id': mainId },
    { 'antigravity/parentConversationId': mainId },
    { parent_conversation_id: mainId },
    { parentConversationId: mainId },
    { 'x-antigravity-turn-metadata': { conversation_id: 'sub-1', parent_conversation_id: mainId } },
    { 'x-antigravity-turn-metadata': JSON.stringify({ conversationId: 'sub-1', parentConversationId: mainId }) },
  ];
  for (const meta of parentVariants) {
    assert.equal(hasAntigravitySubagentMetadata(meta), true, `hasAntigravitySubagentMetadata must detect ${JSON.stringify(meta)}`);
    assert.equal(hasAntigravityCallerMetadata(meta), true, `hasAntigravityCallerMetadata must detect ${JSON.stringify(meta)}`);
    assert.throws(() => antigravityConversationId(meta), err => err.reason === 'access_denied', JSON.stringify(meta));
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: meta }),
      err => err.reason === 'access_denied',
      `list_conversations must refuse subagent ${JSON.stringify(meta)}`,
    );
  }

  // 2. All supported root_conversation_id / rootConversationId mismatch variants (including nested turn metadata) are rejected!
  const rootMismatchVariants = [
    { 'antigravity.google/conversation_id': 'sub-1', 'antigravity.google/rootConversationId': mainId },
    { 'com.google.antigravity/conversationId': 'sub-1', 'com.google.antigravity/root_conversation_id': mainId },
    { 'com.google.antigravity/conversationId': 'sub-1', 'com.google.antigravity/rootConversationId': mainId },
    { 'antigravity/conversationId': 'sub-1', 'antigravity/root_conversation_id': mainId },
    { 'antigravity/conversationId': 'sub-1', 'antigravity/rootConversationId': mainId },
    { conversationId: 'sub-1', root_conversation_id: mainId },
    { conversationId: 'sub-1', rootConversationId: mainId },
    { 'x-antigravity-turn-metadata': { conversation_id: 'sub-1', root_conversation_id: mainId } },
    { 'x-antigravity-turn-metadata': JSON.stringify({ conversationId: 'sub-1', rootConversationId: mainId }) },
  ];
  for (const meta of rootMismatchVariants) {
    assert.equal(hasAntigravitySubagentMetadata(meta), true);
    assert.throws(() => antigravityConversationId(meta), err => err.reason === 'access_denied', JSON.stringify(meta));
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: meta }),
      err => err.reason === 'access_denied',
    );
  }

  // 3. Non-nullish non-string values (array/number/boolean/object) and whitespace-only strings MUST fail closed!
  const invalidValues = [['parent-1'], 0, 123, false, true, {}, '   ', '\t\n'];
  for (const badVal of invalidValues) {
    for (const key of ['antigravity.google/parent_conversation_id', 'com.google.antigravity/parentConversationId', 'parentConversationId', 'rootConversationId']) {
      const meta = { 'antigravity.google/conversation_id': mainId, [key]: badVal };
      assert.equal(hasAntigravitySubagentMetadata(meta), true, `expected true for ${key}=${JSON.stringify(badVal)}`);
      assert.throws(
        () => antigravityConversationId(meta),
        err => err.reason === 'access_denied' || err.reason === 'caller_invalid',
        `expected rejection for ${key}=${JSON.stringify(badVal)}`,
      );
      await assert.rejects(
        executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: meta }),
        err => err.reason === 'access_denied',
        `list_conversations must fail closed for ${key}=${JSON.stringify(badVal)}`,
      );
    }
    const nestedMeta = { 'x-antigravity-turn-metadata': { conversation_id: mainId, parent_conversation_id: badVal } };
    assert.equal(hasAntigravitySubagentMetadata(nestedMeta), true);
    assert.throws(() => antigravityConversationId(nestedMeta), err => err.reason === 'access_denied');
  }

  // 4. Permitted proto3 zero-values: absent, undefined, null, or exact "" for parent_conversation_id, and matching root_conversation_id.
  for (const zeroVal of [undefined, null, '']) {
    const meta = {
      'antigravity.google/conversation_id': mainId,
      'antigravity.google/parent_conversation_id': zeroVal,
      parentConversationId: zeroVal,
      'x-antigravity-turn-metadata': { conversation_id: mainId, parent_conversation_id: zeroVal, rootConversationId: mainId },
    };
    assert.equal(antigravityConversationId(meta), mainId);
  }
  assert.equal(hasAntigravitySubagentMetadata({ 'antigravity.google/parent_conversation_id': '' }), false);
  assert.equal(hasAntigravitySubagentMetadata({ 'antigravity.google/parent_conversation_id': null }), false);
  assert.equal(hasAntigravitySubagentMetadata({ 'antigravity.google/parent_conversation_id': undefined }), false);
});

test('R1-4: maybeAutoStartHost validates lsAddress/csrfToken, scrubs env, enforces 30s per-lsKey cooldown, fails open on missing stateDir, and cleans expired markers', async t => {
  const fixture = await nativeFixture(t);
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  const spawned = [];
  const spySpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };
  const baseNow = Date.now();

  // 1. Missing stateDir (when no caller record is written) fails open without spawning!
  const missingStateDir = path.join(fixture.root, 'does-not-exist-state');
  await runHookRaw(
    { hookEventName: 'SessionStart' },
    {
      MULTI_AGENT_BRIDGE_STATE_DIR: missingStateDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49991',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-missing-dir',
    },
    [],
    { spawnImpl: spySpawn, now: baseNow },
  );
  assert.equal(spawned.length, 0, 'must fail open without spawning when stateDir does not exist');
  assert.equal(fs.existsSync(missingStateDir), false);

  // 2. Rejects invalid lsAddress and [\r\n\0] in csrfToken (even trailing \r\n!).
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  for (const [badAddr, badTok] of [
    ['evil.example.com:8080', 'good-token'],
    ['127.0.0.1:99999', 'good-token'],
    ['127.0.0.1:49991\n', 'good-token'],
    ['127.0.0.1:49991', 'bad-tok\ninjected'],
    ['127.0.0.1:49991', 'bad-tok\r\n'],
    ['127.0.0.1:49991', 'bad-tok\0nul'],
  ]) {
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r1-4' },
      {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        ANTIGRAVITY_LS_ADDRESS: badAddr,
        ANTIGRAVITY_CSRF_TOKEN: badTok,
      },
      [],
      { spawnImpl: spySpawn, now: baseNow },
    );
  }
  assert.equal(spawned.length, 0, 'invalid lsAddress or CRLF/NUL csrfToken must never spawn host');

  // 3. Valid spawn scrubs secrets, strips case-variant MULTI_AGENT_BRIDGE_STATE_DIR, trims vars, and creates autostart-<lsKey>.lock!
  const staleOtherKey = '0123456789abcdef';
  const staleMarker = path.join(callersDir, `autostart-${staleOtherKey}.lock`);
  fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(staleMarker, `${baseNow - 60_000}\n`);

  const validAppData = path.join(fixture.root, 'app-data');
  const validEnv = {
    multi_agent_bridge_state_dir: path.join(fixture.root, 'wrong-lower-state'),
    MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
    ANTIGRAVITY_LS_ADDRESS: '  127.0.0.1:49992  ',
    ANTIGRAVITY_CSRF_TOKEN: '  csrf-valid-r1-4  ',
    ANTIGRAVITY_APP_DATA_DIR: `  ${validAppData}  `,
    ANTIGRAVITY_CONVERSATION_ID: 'secret-conv-must-strip',
    ANTIGRAVITY_PROJECT_ID: 'secret-proj-must-strip',
    OPENCODE_SERVER_PASSWORD: 'secret-oc-password',
    CLAUDE_CODE_OAUTH_TOKEN: 'secret-claude-token',
    CODEX_THREAD_ID: 'secret-codex-thread',
    SAFE_KEEP: 'yes',
  };
  await runHookRaw(
    { hookEventName: 'SessionStart', conversationId: 'ag-r1-4' },
    validEnv,
    [],
    { spawnImpl: spySpawn, now: baseNow },
  );
  assert.equal(spawned.length, 1);
  const childEnv = spawned[0].opts.env;
  assert.equal(childEnv.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:49992');
  assert.equal(childEnv.ANTIGRAVITY_CSRF_TOKEN, 'csrf-valid-r1-4');
  assert.equal(childEnv.ANTIGRAVITY_APP_DATA_DIR, validAppData);
  assert.equal(childEnv.MULTI_AGENT_BRIDGE_STATE_DIR, fixture.stateDir);
  assert.equal(childEnv.multi_agent_bridge_state_dir, undefined, 'case-variant state dir key must be removed');
  assert.equal(childEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(childEnv.ANTIGRAVITY_PROJECT_ID, undefined);
  assert.equal(childEnv.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(childEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(childEnv.CODEX_THREAD_ID, undefined);
  assert.equal(childEnv.SAFE_KEEP, 'yes');
  assert.equal(fs.existsSync(staleMarker), false, 'expired autostart marker for another lsKey must be cleaned up');

  const lsKey = computeLsKey('127.0.0.1:49992', 'csrf-valid-r1-4');
  const markerPath = path.join(callersDir, `autostart-${lsKey}.lock`);
  assert.equal(fs.existsSync(markerPath), true);

  // 4. Within 30s cooldown, repeated hook invocations do NOT respawn!
  await runHookRaw(
    { hookEventName: 'PreInvocation', conversationId: 'ag-r1-4' },
    validEnv,
    [],
    { spawnImpl: spySpawn, now: baseNow + 10_000 },
  );
  assert.equal(spawned.length, 1, 'spawn must be throttled within 30s cooldown');

  // 5. After 30s cooldown expires, auto-start is permitted again!
  await runHookRaw(
    { hookEventName: 'PreInvocation', conversationId: 'ag-r1-4' },
    validEnv,
    [],
    { spawnImpl: spySpawn, now: baseNow + 31_000 },
  );
  assert.equal(spawned.length, 2, 'spawn must be allowed again after 30s cooldown expires');
});

test('R1-6: _meta Priority 1 rejects conflicting exact toolCallId hook records and consumes matching ptu-*.json for conversationId', async t => {
  const fixture = await nativeFixture(t);
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  const now = Date.now();
  const sharedArgs = { app: 'claude', target_id: 'c-1', message: 'identical body' };
  const argsHash = hashAntigravityArgs(sharedArgs);

  // 1. Exact toolCallId conflict: hook recorded conv-B for tc-conflict, _meta claims conv-A -> reject caller_unverified
  //    WITHOUT consuming conv-B's ptu-*.json!
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-B',
    toolCallId: 'tc-conflict',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now,
  });
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {
        'antigravity.google/conversation_id': 'conv-A',
        'antigravity.google/tool_call_id': 'tc-conflict',
      },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args: sharedArgs,
      now: now + 10,
    }),
    err => err.reason === 'caller_unverified' && err.application === 'antigravity',
  );
  const ptuAfterConflict = fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-') && name.endsWith('.json'));
  assert.equal(ptuAfterConflict.length, 1, 'conflicting toolCallId must not consume the other conversation ptu file');

  // 2. Same conversationId with exact toolCallId consumes its ptu-*.json entry!
  const matchedTc = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: {
      'antigravity.google/conversation_id': 'conv-B',
      'antigravity.google/tool_call_id': 'tc-conflict',
    },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sharedArgs,
    now: now + 20,
  });
  assert.equal(matchedTc.conversationId, 'conv-B');
  assert.equal(matchedTc.source, 'meta');
  assert.equal(
    fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-') && name.endsWith('.json')).length,
    0,
    'matching toolCallId ptu-*.json must be consumed under _meta Priority 1',
  );

  // 3. Sibling surface isolation via (toolName, argsHash): both conv-A (has _meta) and conv-B (hook-only) write ptu-*
  //    for identical args. conv-A resolves via _meta and consumes ONLY conv-A's ptu-*, so conv-B then resolves cleanly!
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-A',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: now + 30,
  });
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-B',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: now + 31,
  });

  const resolvedA = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { 'antigravity.google/conversation_id': 'conv-A' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sharedArgs,
    now: now + 35,
  });
  assert.equal(resolvedA.conversationId, 'conv-A');
  assert.equal(resolvedA.source, 'meta');

  const resolvedB = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sharedArgs,
    now: now + 40,
  });
  assert.equal(resolvedB.conversationId, 'conv-B');
  assert.equal(resolvedB.source, 'hook');
  assert.equal(fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-') && name.endsWith('.json')).length, 0);

  // 4. Best-effort behavior: corrupted caller store does NOT break authoritative Priority 1 _meta!
  fs.writeFileSync(path.join(callersDir, 'ses-deadbeefdeadbeef.json'), '{corrupt');
  const resilientMeta = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { 'antigravity.google/conversation_id': 'conv-resilient' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sharedArgs,
    now: now + 50,
  });
  assert.equal(resilientMeta.conversationId, 'conv-resilient');
  assert.equal(resilientMeta.source, 'meta');
});

test('R2-2/R2-4/R2-5: live verify:true subagent refusal, hook subagent skip, root_conversation_id-only list_conversations refusal, and malformed turn-metadata precedence', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const csrfToken = `csrf-r2-bridge-${crypto.randomUUID()}`;
  const mainId = 'ag-r2-main-1';
  const subId = 'ag-r2-sub-live-1';
  const ls = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      [mainId, { id: mainId, annotations: { title: 'Main Conv' }, state: { runState: 'RUN_STATE_IDLE' } }],
      [subId, { id: subId, metadata: { parentConversationId: mainId }, annotations: { title: 'Sub Conv' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    env: {},
  });
  t.after(() => host.close());

  const baseCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. R2-2: Live verify: true refuses subagent callers (with NO subagent fields in _meta!) via BOTH direct LS and host proxy!
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity.google/conversation_id': subId },
      env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      verify: true,
    }),
    err => err.reason === 'access_denied',
    'direct LS verify:true must refuse live subagent conversation with access_denied',
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity.google/conversation_id': subId },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      verify: true,
    }),
    err => err.reason === 'access_denied',
    'host proxy verify:true must refuse live subagent conversation with access_denied',
  );
  // End-to-end send (which enables verify: true) delivers 0 messages and throws access_denied!
  const beforeSubSendCount = claude.pipe.messages.length;
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'must be blocked by live verify:true',
      message_id: 'r2-2-sub-live-send',
    }, {
      ...baseCtx,
      metadata: { 'antigravity.google/conversation_id': subId },
    }),
    err => err.reason === 'access_denied',
  );
  assert.equal(claude.pipe.messages.length, beforeSubSendCount);

  // Main conversation still verifies cleanly under verify: true!
  const verifiedMain = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { 'antigravity.google/conversation_id': mainId },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    verify: true,
  });
  assert.equal(verifiedMain.conversationId, mainId);

  // Live verify: true with stale CSRF (401 -> access_denied) on isolated stateDir (no fallback host) preserves access_denied!
  const staleCsrfDir = path.join(fixture.root, 'stale-csrf-state');
  fs.mkdirSync(staleCsrfDir, { recursive: true, mode: 0o700 });
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: staleCsrfDir,
      metadata: { 'antigravity.google/conversation_id': mainId },
      env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'wrong-csrf-r2' },
      verify: true,
    }),
    err => err.reason === 'access_denied',
  );

  // 2. R2-2 (hook): hooks/antigravity-caller.mjs writes zero files for subagent SessionStart/PreInvocation,
  //    writes ONLY denied-*.json (zero ptu-*/ses-* positive caller files) for subagent PreToolUse,
  //    and preserves the exact stdout contract for every event!
  const hookFixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: hookFixture.stateDir };
  const callersDir = path.join(hookFixture.stateDir, 'antigravity-callers');

  const subSessionPayloads = [
    { hookEventName: 'SessionStart', conversationId: 'sub-hook-4', parentConversationId: mainId },
    { hookEventName: 'PreInvocation', conversationId: 'sub-hook-5', root_conversation_id: mainId },
    { hookEventName: 'SessionStart', conversationId: 'sub-hook-6', metadata: { parentConversationId: mainId } },
  ];
  for (const payload of subSessionPayloads) {
    assert.equal(await runHookRaw(payload, hookEnv), '{}\n', `stdout contract must be preserved for subagent ${payload.hookEventName}`);
  }
  assert.equal(fs.existsSync(callersDir), false, 'subagent SessionStart/PreInvocation payloads must write zero files');

  const subPtuPayloads = [
    { hookEventName: 'PreToolUse', conversationId: 'sub-hook-1', parentConversationId: mainId, toolName: 'send', toolInput: { app: 'claude', target_id: 'c1', message: 'hi' } },
    { hookEventName: 'PreToolUse', conversationId: 'sub-hook-2', parent_conversation_id: mainId, toolName: 'send', toolInput: { app: 'claude', target_id: 'c1', message: 'hi' } },
    { hookEventName: 'PreToolUse', conversationId: 'sub-hook-3', rootConversationId: mainId, toolName: 'send', toolInput: { app: 'claude', target_id: 'c1', message: 'hi' } },
  ];
  for (const payload of subPtuPayloads) {
    assert.equal(await runHookRaw(payload, hookEnv, ['--event=PreToolUse']), '', 'stdout contract must be preserved for subagent PreToolUse');
  }
  const subPtuFiles = fs.readdirSync(callersDir);
  assert.equal(subPtuFiles.filter(name => name.startsWith('denied-')).length, 3, 'subagent PreToolUse payloads must record denied-*.json');
  assert.equal(subPtuFiles.some(name => name.startsWith('ptu-') || name.startsWith('ses-')), false, 'subagent PreToolUse must write zero positive caller files');
  assert.equal(lookupAntigravityCaller({ stateDir: hookFixture.stateDir, allowSessionFallback: true }), null);

  // Main conversation with matching rootConversationId still records normally!
  assert.equal(
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: mainId, rootConversationId: mainId }, hookEnv),
    '{}\n',
  );
  assert.equal(fs.existsSync(callersDir), true);
  assert.equal(lookupAntigravityCaller({ stateDir: hookFixture.stateDir, allowSessionFallback: true })?.conversationId, mainId);

  // 3. R2-4: root_conversation_id-only _meta (no conversation_id) fails closed with access_denied on list_conversations!
  const rootOnlyVariants = [
    { 'antigravity.google/root_conversation_id': mainId },
    { root_conversation_id: mainId },
    { rootConversationId: mainId },
    { 'com.google.antigravity/rootConversationId': mainId },
  ];
  for (const meta of rootOnlyVariants) {
    assert.throws(() => antigravityConversationId(meta), err => err.reason === 'access_denied', JSON.stringify(meta));
    await assert.rejects(
      resolveAntigravityCaller({ stateDir: fixture.stateDir, metadata: meta, env: {} }),
      err => err.reason === 'access_denied',
      JSON.stringify(meta),
    );
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: meta }),
      err => err.reason === 'access_denied',
      `list_conversations must refuse root_conversation_id-only _meta: ${JSON.stringify(meta)}`,
    );
  }

  // 4. R2-5: Malformed x-antigravity-turn-metadata alongside top-level subagent keys throws access_denied (NEVER caller_invalid)!
  const malformedTurnWithSubagent = [
    { 'x-antigravity-turn-metadata': '{broken-json', 'antigravity.google/parent_conversation_id': mainId },
    { 'x-antigravity-turn-metadata': '{broken-json', parentConversationId: mainId },
    { 'x-antigravity-turn-metadata': null, parent_conversation_id: mainId },
    { 'x-antigravity-turn-metadata': 42, 'antigravity.google/root_conversation_id': mainId },
    { 'x-antigravity-turn-metadata': '{broken-json', rootConversationId: mainId, 'antigravity.google/conversation_id': 'sub-x' },
  ];
  for (const meta of malformedTurnWithSubagent) {
    assert.throws(() => antigravityConversationId(meta), err => err.reason === 'access_denied', JSON.stringify(meta));
    await assert.rejects(
      resolveAntigravityCaller({ stateDir: fixture.stateDir, metadata: meta, env: {} }),
      err => err.reason === 'access_denied',
      JSON.stringify(meta),
    );
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: meta }),
      err => err.reason === 'access_denied',
      `list_conversations must throw access_denied on malformed turn metadata + top-level subagent keys: ${JSON.stringify(meta)}`,
    );
  }

  // Malformed x-antigravity-turn-metadata WITHOUT any top-level subagent keys still throws caller_invalid!
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'x-antigravity-turn-metadata': '{broken-json' },
      env: {},
    }),
    err => err.reason === 'caller_invalid',
  );
});

test('R3-1: live-LS Antigravity subagent enforcement rejects subagents across send, list_deliveries, list_conversations, and bridge_doctor (direct & host) while failing open on non-subagent errors when verify=false', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const csrfToken = `csrf-r3-sub-${crypto.randomUUID()}`;
  const mainId = 'ag-r3-main';
  const subId = 'ag-r3-sub';
  const ls = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      [mainId, {
        conversationId: mainId,
        annotations: { title: 'Main R3 Root', archived: false },
        state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-28T06:00:00Z' },
      }],
      [subId, {
        conversationId: subId,
        parentConversationId: mainId,
        annotations: { title: 'Subagent R3 Child', archived: false },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-28T06:01:00Z' },
      }],
    ]),
  });
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => host.close());

  const modes = [
    {
      label: 'direct-ls',
      env: {
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
    },
    {
      label: 'host-proxy',
      env: {
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    },
  ];

  for (const mode of modes) {
    const baseCtx = {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      env: mode.env,
    };
    // Subagent caller with ONLY conversation_id in _meta (no parent/root keys) MUST be refused on ALL 4 tools!
    const subMeta = { 'antigravity.google/conversation_id': subId };
    const sentBefore = claude.pipe.messages.length;
    await assert.rejects(
      executeBridgeTool('send', {
        app: 'claude',
        target_id: claude.sessionId,
        message: `blocked subagent send (${mode.label})`,
        message_id: `r3-sub-send-${mode.label}`,
      }, { ...baseCtx, metadata: subMeta }),
      err => err.reason === 'access_denied',
      `${mode.label}: send must reject live-LS subagent`,
    );
    assert.equal(claude.pipe.messages.length, sentBefore, `${mode.label}: subagent send must deliver 0 messages`);

    await assert.rejects(
      executeBridgeTool('list_deliveries', {}, { ...baseCtx, metadata: subMeta }),
      err => err.reason === 'access_denied',
      `${mode.label}: list_deliveries must reject live-LS subagent`,
    );
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: subMeta }),
      err => err.reason === 'access_denied',
      `${mode.label}: list_conversations must reject live-LS subagent`,
    );
    const subDoc = await executeBridgeTool('bridge_doctor', {}, { ...baseCtx, metadata: subMeta });
    assert.equal(subDoc.ready, false, `${mode.label}: bridge_doctor must report ready=false for live-LS subagent`);
    const subCallerCheck = subDoc.checks.find(c => c.name === 'caller');
    assert.equal(subCallerCheck?.status, 'fail', `${mode.label}: caller check must fail for live-LS subagent`);
    assert.match(subCallerCheck?.detail ?? '', /subagent calls are refused/i);
    assert.ok(subDoc.issues.some(issue => issue.reason === 'access_denied'), `${mode.label}: issues must carry access_denied`);

    // Also via env.ANTIGRAVITY_CONVERSATION_ID (no _meta at all) on list_conversations, list_deliveries, bridge_doctor:
    const envSubCtx = { ...baseCtx, env: { ...mode.env, ANTIGRAVITY_CONVERSATION_ID: subId } };
    await assert.rejects(
      executeBridgeTool('list_conversations', { app: 'claude' }, envSubCtx),
      err => err.reason === 'access_denied',
      `${mode.label}: list_conversations via env must reject live-LS subagent`,
    );
    await assert.rejects(
      executeBridgeTool('list_deliveries', {}, envSubCtx),
      err => err.reason === 'access_denied',
      `${mode.label}: list_deliveries via env must reject live-LS subagent`,
    );
    const envSubDoc = await executeBridgeTool('bridge_doctor', {}, envSubCtx);
    assert.equal(envSubDoc.ready, false);
    assert.equal(envSubDoc.checks.find(c => c.name === 'caller')?.status, 'fail');
    assert.ok(envSubDoc.issues.some(issue => issue.reason === 'access_denied'));

    // Main root conversation succeeds cleanly across all 4 tools!
    const mainMeta = { 'antigravity.google/conversation_id': mainId };
    const listed = await executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: mainMeta });
    assert.equal(listed.app, 'claude');
    const deliveries = await executeBridgeTool('list_deliveries', {}, { ...baseCtx, metadata: mainMeta });
    assert.equal(deliveries.sender_id, mainId);
    const mainDoc = await executeBridgeTool('bridge_doctor', {}, { ...baseCtx, metadata: mainMeta });
    assert.equal(mainDoc.checks.find(c => c.name === 'caller')?.status, 'pass');

    // Synthetic caller ID (404 not_found on mock LS) still works cleanly when verify=false!
    const syntheticMeta = { 'antigravity.google/conversation_id': 'ag-r3-synthetic-unlisted' };
    const synthListed = await executeBridgeTool('list_conversations', { app: 'claude' }, { ...baseCtx, metadata: syntheticMeta });
    assert.equal(synthListed.app, 'claude');
    const synthDeliveries = await executeBridgeTool('list_deliveries', {}, { ...baseCtx, metadata: syntheticMeta });
    assert.equal(synthDeliveries.sender_id, 'ag-r3-synthetic-unlisted');
  }

  // Non-subagent LS 401/access_denied MUST still fail open when verify=false so bridge_doctor diagnoses the 401 host cleanly!
  const authFixture = await nativeFixture(t);
  const authHost = await startAntigravityHostServer({
    stateDir: authFixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken: 'wrong-csrf-token-r3',
    binary: { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] },
    env: {},
  });
  t.after(() => authHost.close());
  const authDoc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: authFixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    metadata: { 'antigravity.google/conversation_id': mainId },
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(authDoc.checks.find(c => c.name === 'caller')?.status, 'pass', 'non-subagent LS 401 must not fail caller check in bridge_doctor');
  assert.equal(authDoc.checks.find(c => c.name === 'antigravity_host')?.status, 'fail');
  assert.equal(authDoc.diagnosis?.reason, 'access_denied');
});

test('Antigravity archived subagents remain denied to read-only callers through direct and shared hosts', async t => {
  const { stateDir } = await nativeFixture(t);
  const csrfToken = 'test';
  const conversationId = 'archived-child';
  const { lsAddress } = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([[conversationId, { conversationId, archived: true, parentConversationId: 'main' }]]),
  });
  const host = await startAntigravityHostServer({ stateDir, lsAddress, csrfToken, env: {} });
  t.after(() => host.close());
  for (const env of [{ ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken }, {}]) {
    await assert.rejects(resolveAntigravityCaller({
      stateDir, metadata: { conversationId }, env, toolName: 'list_deliveries', args: {}, verify: false,
    }), error => error.reason === 'access_denied' && error.subagent === true);
  }
});

test('Antigravity caller checks preserve direct denials across unrelated surfaces', async t => {
  const { stateDir } = await nativeFixture(t);
  const csrfToken = 'test';
  const direct = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      ['child', { conversationId: 'child', archived: true, parentConversationId: 'main' }],
      ['archived', { conversationId: 'archived', archived: true }],
    ]),
  });
  const sibling = await mockLsServer(t, {
    csrfToken, conversations: new Map([['other', { conversationId: 'other' }]]),
  });
  const host = await startAntigravityHostServer({ stateDir, lsAddress: sibling.lsAddress, csrfToken, env: {} });
  t.after(() => host.close());
  const env = { ANTIGRAVITY_LS_ADDRESS: direct.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken };
  const check = (conversationId, verify) => resolveAntigravityCaller({
    stateDir, env, metadata: { conversationId }, verify, toolName: verify ? 'send' : 'list_deliveries', args: {},
  });
  const denied = error => error.reason === 'access_denied' && error.subagent === true;
  assert.equal((await check('other', true)).conversationId, 'other');
  await t.test('missing on sibling', () => assert.rejects(check('child', false), denied));
  await sibling.close();
  await t.test('offline sibling on send', () => assert.rejects(check('child', true), denied));
  await t.test('archived root on send', () => assert.rejects(check('archived', true), { reason: 'caller_invalid' }));
  await t.test('direct miss on send', () => assert.rejects(check('unknown', true), { reason: 'caller_invalid' }));
});

test('Antigravity caller correlation cannot consume a later conversation’s hook while queued', async t => {
  const { stateDir } = await nativeFixture(t);
  const now = Date.now();
  const args = {};
  const options = { stateDir, env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' }, toolName: 'list_deliveries', args, now };
  recordAntigravityCaller({
    stateDir, event: 'PreToolUse', conversationId: 'later', toolName: options.toolName,
    argsHash: hashAntigravityArgs(args), now: now - 1000,
  });
  await assert.rejects(resolveAntigravityCaller({ ...options, receivedAt: now - 2000 }),
    error => error.reason === 'caller_unverified');
  const later = await resolveAntigravityCaller({ ...options, receivedAt: now });
  assert.equal(later.conversationId, 'later');
});

test('Antigravity caller correlation binds exact call IDs to the recorded tool', async t => {
  const { stateDir } = await nativeFixture(t);
  recordAntigravityCaller({
    stateDir, event: 'PreToolUse', conversationId: 'main', toolCallId: 'unique', toolName: 'bridge_doctor',
  });
  const options = { stateDir, toolCallId: 'unique' };
  assert.throws(() => lookupAntigravityCaller({ ...options, toolName: 'send' }),
    error => error.reason === 'caller_unverified');
  assert.equal(lookupAntigravityCaller({ ...options, toolName: 'bridge_doctor' }).conversationId, 'main');
});

test('Antigravity child PreToolUse denies only its exact call before main caller fallback', async t => {
  const { stateDir } = await nativeFixture(t);
  const env = { MULTI_AGENT_BRIDGE_STATE_DIR: stateDir, ANTIGRAVITY_CONVERSATION_ID: 'main' };
  const now = Date.now();
  for (const toolName of ['send', 'list_deliveries']) {
    const id = 'child-' + toolName;
    const result = await runHookRaw({
      hookEventName: 'PreToolUse', conversationId: 'child', parentConversationId: 'main',
      toolCall: { id, name: toolName, args: {} },
    }, env, ['--event=PreToolUse'], { now });
    assert.equal(result, '');
    const check = (metadata, extra = {}) => resolveAntigravityCaller({
      stateDir, env, toolName, args: {}, metadata, now: now + 1, ...extra,
    });
    const denied = { reason: 'access_denied', subagent: true };
    const native = { 'antigravity.google/tool_call_id': id };
    await assert.rejects(check(native, { antigravityClient: true }), denied);
    await assert.rejects(check(native), denied);
    await assert.rejects(check({ tool_call_id: id, conversation_id: 'main' }), denied);
    assert.equal((await check({ tool_call_id: 'unrelated' })).conversationId, 'main');
    assert.equal((await check(native, { receivedAt: now - 1 })).conversationId, 'main');
    assert.equal((await check(native, { now: now + CALLER_TTL_MS + 1 })).conversationId, 'main');
    assert.equal(lookupAntigravityCaller({ stateDir, now }), null);
  }
});

test('Antigravity stale cooldown takeover preserves a concurrent fresh claim', async t => {
  const { stateDir } = await nativeFixture(t);
  const env = {
    MULTI_AGENT_BRIDGE_STATE_DIR: stateDir,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:12345',
    ANTIGRAVITY_CSRF_TOKEN: 'test',
  };
  const now = Date.now();
  const dir = path.join(stateDir, 'antigravity-callers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = computeLsKey(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);
  const marker = path.join(dir, 'autostart-' + key + '.lock');
  fs.writeFileSync(marker, String(now - 31_000));
  const read = fs.readFileSync;
  let replaced = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const value = read(file, ...args);
    if (file === marker && !replaced) {
      replaced = true;
      fs.unlinkSync(marker);
      fs.writeFileSync(marker, String(now - 1), { flag: 'wx' });
    }
    return value;
  });
  let spawned = 0;
  await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'main' }, env, [], {
    now, spawnImpl() { spawned++; },
  });
  assert.equal(replaced, true);
  assert.equal(spawned, 0);
  assert.equal(Number(read(marker)), now - 1);
});

test('Antigravity caller hook rejects nested turn subagents', async t => {
  const { stateDir } = await nativeFixture(t);
  await runHookRaw({
    hookEventName: 'SessionStart', conversationId: 'nested',
    metadata: { 'x-antigravity-turn-metadata': '{"rootConversationId":"main"}' },
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: stateDir });
  assert.equal(lookupAntigravityCaller({ stateDir }), null);
});

test('Antigravity caller hook honors ambient or staged host opt-out', async t => {
  const { stateDir, root } = await nativeFixture(t);
  const configUrl = path.join(root, 'mcp-source.json');
  const run = async env => {
    let spawned = false;
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'main' },
      { MULTI_AGENT_BRIDGE_STATE_DIR: stateDir, ...env }, [], { configUrl, spawnImpl() { spawned = true; } });
    return spawned;
  };
  const lsEnv = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:23456', ANTIGRAVITY_CSRF_TOKEN: 'test' };
  const off = { MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST: 'off' };
  assert.equal(await run({ ...lsEnv, ...off }), false);
  for (const invalid of ['{', '{}', ' '.repeat(65_537)]) {
    fs.writeFileSync(configUrl, invalid);
    assert.equal(await run(lsEnv), false, 'unreadable pins must prevent auto-start');
  }
  fs.unlinkSync(configUrl);
  fs.mkdirSync(configUrl);
  assert.equal(await run(lsEnv), false, 'a blocked config must prevent auto-start');
  fs.rmdirSync(configUrl);
  fs.writeFileSync(configUrl, JSON.stringify({ mcpServers: { 'multi-agent-bridge': { env: off } } }));
  assert.equal(await run(lsEnv), false);
  assert.equal(lookupAntigravityCaller({ stateDir }).conversationId, 'main');
  fs.unlinkSync(configUrl);
  assert.equal(await run(lsEnv), true);
});

test('R3-5: runAntigravityCallerHook swallows async stdout EPIPE errors and detaches its error listener cleanly', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };

  // 1. Async EPIPE emitted via Writable callback (Node invokes cb before nextTick 'error') must not escape or leak listeners.
  const epipeStdout = new Writable({
    write(_chunk, _enc, cb) {
      process.nextTick(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    },
  });
  const stdin1 = new PassThrough();
  const run1 = runAntigravityCallerHook({ stdin: stdin1, stdout: epipeStdout, env: hookEnv, argv: [] });
  stdin1.end(JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'ag-r3-epipe-1' }));
  await run1;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(epipeStdout.listenerCount('error'), 0, 'async EPIPE error listener must detach after setImmediate');

  // 2. Synchronous write throw followed by async 'error' must also be swallowed and cleaned up.
  const syncThrowStdout = new PassThrough();
  syncThrowStdout.write = () => {
    process.nextTick(() => syncThrowStdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  };
  const stdin2 = new PassThrough();
  const run2 = runAntigravityCallerHook({ stdin: stdin2, stdout: syncThrowStdout, env: hookEnv, argv: [] });
  stdin2.end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'ag-r3-epipe-2' }));
  await run2;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(syncThrowStdout.listenerCount('error'), 0, 'sync-throw stdout error listener must detach after setImmediate');

  // 3. Normal healthy PassThrough emits '{}\\n' and detaches its temporary error listener cleanly.
  const healthyStdout = new PassThrough();
  let captured = '';
  healthyStdout.setEncoding('utf8').on('data', chunk => { captured += chunk; });
  const stdin3 = new PassThrough();
  const run3 = runAntigravityCallerHook({ stdin: stdin3, stdout: healthyStdout, env: hookEnv, argv: [] });
  stdin3.end(JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'ag-r3-epipe-3' }));
  await run3;
  // PassThrough invokes the write callback on nextTick, which then schedules setImmediate detachment.
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(captured, '{}\n');
  assert.equal(healthyStdout.listenerCount('error'), 0, 'healthy stdout error listener must detach after setImmediate');
});

test('R4-1: resolveAntigravityCaller sets unidentified:true ONLY on no-identity/no-hook misses and leaves all other rejections untagged', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const csrfToken = `csrf-r4-1-${crypto.randomUUID()}`;
  const mainId = 'ag-r4-main';
  const subId = 'ag-r4-sub';
  const archivedId = 'ag-r4-archived';
  const ls = await mockLsServer(t, {
    csrfToken,
    conversations: new Map([
      [mainId, { conversationId: mainId, annotations: { title: 'Main', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
      [subId, { conversationId: subId, parentConversationId: mainId, annotations: { title: 'Sub', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
      [archivedId, { conversationId: archivedId, annotations: { title: 'Archived', archived: true }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });

  const now = Date.now();
  const baseArgs = { app: 'claude' };

  // 1. Strictly "no caller identity / no matching PreToolUse hook" misses carry unidentified: true.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'list_conversations',
      args: baseArgs,
      allowSessionFallback: false,
      now,
    }),
    err => err.reason === 'caller_unverified' && err.application === 'antigravity' && err.unidentified === true,
    'hookless allowHookStore + !allowSessionFallback miss must carry unidentified: true',
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: {},
      toolName: 'list_conversations',
      args: baseArgs,
      allowSessionFallback: false,
      now,
    }),
    err => err.reason === 'caller_invalid' && err.application === 'antigravity' && err.unidentified === true,
    'hookless !allowHookStore miss must carry unidentified: true',
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'bridge_doctor',
      args: {},
      allowSessionFallback: true,
      now,
    }),
    err => err.reason === 'caller_invalid' && err.application === 'antigravity' && err.unidentified === true,
    'empty hook store with allowSessionFallback: true miss must carry unidentified: true',
  );

  // Hookless main-session list_conversations still succeeds cleanly!
  const hooklessList = await executeBridgeTool('list_conversations', { app: 'claude' }, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(hooklessList.app, 'claude');
  assert.equal(hooklessList.conversations.length, 1);

  // 2. EVERY non-unidentified rejection must leave unidentified !== true (strictly undefined).
  const assertNotUnidentified = (reason, extra = () => true) => err =>
    err.reason === reason && err.unidentified === undefined && extra(err);

  // 2a. Subagent markers & live-LS subagent -> access_denied, unidentified: undefined.
  await assert.rejects(
    resolveAntigravityCaller({ stateDir: fixture.stateDir, metadata: { parentConversationId: mainId }, env: {}, now }),
    assertNotUnidentified('access_denied', err => err.subagent === true),
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity.google/conversation_id': subId },
      env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
      verify: false,
      now,
    }),
    assertNotUnidentified('access_denied', err => err.subagent === true),
  );

  // 2b. Malformed x-antigravity-turn-metadata & empty present _meta key -> caller_invalid, unidentified: undefined.
  for (const badMeta of [
    { 'x-antigravity-turn-metadata': '{broken-json' },
    { 'x-antigravity-turn-metadata': null },
    { 'x-antigravity-turn-metadata': '{}' },
    { 'antigravity.google/conversation_id': '' },
  ]) {
    await assert.rejects(
      resolveAntigravityCaller({ stateDir: fixture.stateDir, metadata: badMeta, env: {}, now }),
      assertNotUnidentified('caller_invalid'),
      `malformed/empty _meta ${JSON.stringify(badMeta)} must NOT set unidentified`,
    );
  }

  // 2c. Conflicting _meta conversation IDs -> caller_invalid, unidentified: undefined.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity.google/conversation_id': 'conv-a', conversationId: 'conv-b' },
      env: {},
      now,
    }),
    assertNotUnidentified('caller_invalid'),
  );

  // 2d. Invalid ANTIGRAVITY_CONVERSATION_ID -> caller_invalid, unidentified: undefined.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { ANTIGRAVITY_CONVERSATION_ID: '-invalid-leading-dash' },
      now,
    }),
    assertNotUnidentified('caller_invalid'),
  );

  // 2e. reconcileMetaHookEntry toolCallId conflict and toolName mismatch -> caller_unverified, unidentified: undefined.
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-hook-owner',
    toolCallId: 'tc-r4-conflict',
    toolName: 'list_conversations',
    argsHash: hashAntigravityArgs(baseArgs),
    event: 'PreToolUse',
    now,
  });
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {
        'antigravity.google/conversation_id': 'conv-meta-other',
        'antigravity.google/tool_call_id': 'tc-r4-conflict',
      },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'list_conversations',
      args: baseArgs,
      allowSessionFallback: false,
      now: now + 5,
    }),
    assertNotUnidentified('caller_unverified'),
  );
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {
        'antigravity.google/conversation_id': 'conv-hook-owner',
        'antigravity.google/tool_call_id': 'tc-r4-conflict',
      },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args: baseArgs,
      allowSessionFallback: false,
      now: now + 6,
    }),
    assertNotUnidentified('caller_unverified'),
  );

  // 2f. Hook vs ANTIGRAVITY_CONVERSATION_ID conflict -> caller_unverified, unidentified: undefined.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity.google/tool_call_id': 'tc-r4-conflict' },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-env-other' },
      toolName: 'list_conversations',
      args: baseArgs,
      allowSessionFallback: false,
      now: now + 7,
    }),
    assertNotUnidentified('caller_unverified'),
  );

  // 2g. Archived and missing callers under verify: true -> caller_invalid, unidentified: undefined.
  for (const badId of [archivedId, 'ag-r4-does-not-exist']) {
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity.google/conversation_id': badId },
        env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
        verify: true,
        now: now + 8,
      }),
      assertNotUnidentified('caller_invalid'),
      `verify:true rejection for ${badId} must NOT set unidentified`,
    );
  }

  // 3. End-to-end list_conversations fails closed on every non-unidentified rejection!
  const listCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  await assert.rejects(
    executeBridgeTool('list_conversations', baseArgs, { ...listCtx, metadata: { 'x-antigravity-turn-metadata': '{broken-json' } }),
    assertNotUnidentified('caller_invalid'),
    'list_conversations must fail closed on malformed x-antigravity-turn-metadata',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', baseArgs, {
      ...listCtx,
      metadata: { 'antigravity.google/conversation_id': 'conv-a', conversationId: 'conv-b' },
    }),
    assertNotUnidentified('caller_invalid'),
    'list_conversations must fail closed on conflicting _meta conversation IDs',
  );
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-hook-owner',
    toolCallId: 'tc-r4-list-conflict',
    toolName: 'list_conversations',
    argsHash: hashAntigravityArgs(baseArgs),
    event: 'PreToolUse',
    now: Date.now(),
  });
  await assert.rejects(
    executeBridgeTool('list_conversations', baseArgs, {
      ...listCtx,
      metadata: {
        'antigravity.google/conversation_id': 'conv-meta-other',
        'antigravity.google/tool_call_id': 'tc-r4-list-conflict',
      },
    }),
    assertNotUnidentified('caller_unverified'),
    'list_conversations must fail closed on reconcileMetaHookEntry toolCallId conflict',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', baseArgs, {
      ...listCtx,
      metadata: { 'antigravity.google/tool_call_id': 'tc-x', tool_call_id: 'tc-y' },
    }),
    assertNotUnidentified('caller_unverified'),
    'list_conversations must fail closed on conflicting _meta tool-call IDs',
  );
});

test('R4-3: metaToolCallId skips empty/whitespace proto3 aliases, checks all distinct IDs against denied-*.json first, and rejects conflicting tool-call IDs', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const now = Date.now();
  const listArgs = { app: 'claude' };

  recordDeniedAntigravityCall({ stateDir: fixture.stateDir, toolCallId: 'tc-denied-child', now });

  // 1. Empty string / whitespace on earlier alias keys must NOT shadow a later populated denied tool-call ID!
  for (const shadowedMeta of [
    { 'antigravity.google/tool_call_id': '', tool_call_id: 'tc-denied-child', conversationId: 'main' },
    { 'antigravity.google/tool_call_id': '   ', 'antigravity/toolCallId': '', toolCallId: 'tc-denied-child', conversationId: 'main' },
    { 'antigravity.google/tool_call_id': '', toolUseId: '  tc-denied-child  ' },
    { 'antigravity.google/tool_call_id': '', tool_use_id: 'tc-denied-child' },
  ]) {
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: shadowedMeta,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'main' },
        toolName: 'list_conversations',
        args: listArgs,
        now: now + 10,
      }),
      err => err.reason === 'access_denied' && err.subagent === true && err.unidentified === undefined,
      `denied toolCallId must not be shadowed by empty alias: ${JSON.stringify(shadowedMeta)}`,
    );
    await assert.rejects(
      executeBridgeTool('list_conversations', listArgs, {
        stateDir: fixture.stateDir,
        registryDir: claude.registryDir,
        processProbe: claude.processProbe,
        platform: 'win32',
        metadata: shadowedMeta,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'main', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      }),
      err => err.reason === 'access_denied' && err.subagent === true,
      `list_conversations must block denied toolCallId even when earlier alias is empty: ${JSON.stringify(shadowedMeta)}`,
    );
  }

  // 2. Empty earlier alias must NOT hide a later populated tool-call ID from reconcileMetaHookEntry or hook lookup!
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-hook-real',
    toolCallId: 'tc-real-ptu',
    toolName: 'send',
    argsHash: hashAntigravityArgs({ app: 'claude', target_id: 'c1', message: 'hi' }),
    event: 'PreToolUse',
    now: now + 20,
  });
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {
        'antigravity.google/conversation_id': 'conv-spoofed',
        'antigravity.google/tool_call_id': '',
        tool_call_id: 'tc-real-ptu',
      },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args: { app: 'claude', target_id: 'c1', message: 'hi' },
      now: now + 25,
    }),
    err => err.reason === 'caller_unverified' && err.application === 'antigravity' && err.unidentified === undefined,
    'reconcileMetaHookEntry must see later tool_call_id even when antigravity.google/tool_call_id is empty string',
  );
  // Matching hook lookup with empty earlier alias resolves and consumes ptu-* cleanly!
  const matchedHook = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: {
      'antigravity.google/tool_call_id': '',
      'antigravity/toolCallId': '   ',
      tool_call_id: '  tc-real-ptu  ',
    },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: { app: 'claude', target_id: 'c1', message: 'different' },
    now: now + 30,
  });
  assert.equal(matchedHook.conversationId, 'conv-hook-real');
  assert.equal(matchedHook.source, 'hook');

  // 3. Duplicate aliases with identical trimmed value succeed cleanly.
  const sameAlias = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: {
      'antigravity.google/conversation_id': 'conv-main-ok',
      'antigravity.google/tool_call_id': '  tc-same-1  ',
      tool_call_id: 'tc-same-1',
      toolUseId: '',
    },
    env: {},
    now: now + 35,
  });
  assert.equal(sameAlias.conversationId, 'conv-main-ok');

  // 4. Multiple DISTINCT non-empty tool-call IDs where ANY is denied -> checks ALL against denied-*.json FIRST -> subagentDenied()!
  for (const conflictWithDenied of [
    { 'antigravity.google/tool_call_id': 'tc-benign', tool_call_id: 'tc-denied-child', conversationId: 'main' },
    { 'antigravity.google/tool_call_id': 'tc-denied-child', toolCallId: 'tc-benign', conversationId: 'main' },
    { 'antigravity/toolCallId': '', toolCallId: 'tc-benign', tool_use_id: 'tc-denied-child' },
  ]) {
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: conflictWithDenied,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'main' },
        now: now + 40,
      }),
      err => err.reason === 'access_denied' && err.subagent === true && err.unidentified === undefined,
      `conflicting toolCallIds with any denied ID must throw subagentDenied(): ${JSON.stringify(conflictWithDenied)}`,
    );
  }

  // 5. Multiple DISTINCT non-empty tool-call IDs where NONE is denied -> caller_unverified (NOT unidentified)!
  for (const conflictMeta of [
    { 'antigravity.google/tool_call_id': 'tc-alpha', tool_call_id: 'tc-beta', conversationId: 'main' },
    { 'antigravity.google/tool_call_id': '', toolCallId: 'tc-alpha', toolUseId: 'tc-beta' },
  ]) {
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: conflictMeta,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'main' },
        toolName: 'list_conversations',
        args: listArgs,
        now: now + 45,
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity' && err.unidentified === undefined,
      `conflicting non-denied toolCallIds must throw caller_unverified without unidentified: ${JSON.stringify(conflictMeta)}`,
    );
  }
});

test('R5 P0-1: subagent PreToolUse denies all 4 bypass vectors when MCP _meta omits toolCallId, handles empty conversationId+rootConversationId, and caps denied-*.json', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  const baseAgCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    antigravityClient: true,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const isSubagentDenied = err => err.reason === 'access_denied' && err.subagent === true && err.unidentified === undefined;

  // Vector 1: list_conversations without _meta.toolCallId (hook received call_mcp_tool with toolCall.id, MCP call has empty _meta).
  const listArgs = { app: 'claude' };
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-v1',
      parentConversationId: 'main-parent',
      toolCall: {
        id: 'call_sub_list_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', ToolName: 'list_conversations', Arguments: listArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', listArgs, { ...baseAgCtx, metadata: {} }),
    isSubagentDenied,
    'Vector 1: subagent list_conversations without _meta.toolCallId must be refused with access_denied',
  );
  // Atomic single-use claim: denial file was consumed so a subsequent main-session call succeeds.
  assert.equal(fs.readdirSync(callersDir).filter(name => name.startsWith('denied-')).length, 0);
  const afterList = await executeBridgeTool('list_conversations', listArgs, { ...baseAgCtx, metadata: {} });
  assert.equal(afterList.app, 'claude');

  // Vector 2: bridge_doctor with fresh parent ses-*.json (must NOT fall back to parent session!).
  await invokeCallerHook({ hookEventName: 'SessionStart', conversationId: 'main-parent', cwd: fixture.cwd }, hookEnv);
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-v2',
      parentConversationId: 'main-parent',
      toolCall: {
        id: 'call_sub_doc_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor' },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  const subDoc = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgCtx,
    metadata: {},
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(subDoc.ready, false, 'Vector 2: subagent bridge_doctor must fail closed even with fresh parent ses-*.json');
  assert.equal(subDoc.checks.find(c => c.name === 'caller')?.status, 'fail');
  assert.ok(subDoc.issues.some(issue => issue.check === 'caller' && issue.reason === 'access_denied'));
  // After atomic consumption, parent's own bridge_doctor succeeds via ses-*.json!
  const parentDoc = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgCtx,
    metadata: {},
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(parentDoc.checks.find(c => c.name === 'caller')?.status, 'pass');

  // Vector 3: send and list_deliveries with ANTIGRAVITY_CONVERSATION_ID in MCP env (and allowHookStore=false!).
  const envOnlyCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { ANTIGRAVITY_CONVERSATION_ID: 'main-parent', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const sendArgs = { app: 'claude', target_id: claude.sessionId, message: 'subagent env bypass attempt', message_id: 'r5-p0-env-send' };
  const msgsBefore = claude.pipe.messages.length;
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-v3',
      rootConversationId: 'main-parent',
      toolCall: {
        id: 'call_sub_send_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sendArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  await assert.rejects(
    executeBridgeTool('send', sendArgs, { ...envOnlyCtx, metadata: {} }),
    isSubagentDenied,
    'Vector 3a: subagent send without _meta.toolCallId must be refused before env.ANTIGRAVITY_CONVERSATION_ID',
  );
  assert.equal(claude.pipe.messages.length, msgsBefore, 'refused subagent send must deliver 0 messages');

  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-v3',
      parent_conversation_id: 'main-parent',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'list_deliveries', Arguments: {} },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  await assert.rejects(
    executeBridgeTool('list_deliveries', {}, { ...envOnlyCtx, metadata: {} }),
    isSubagentDenied,
    'Vector 3b: subagent list_deliveries without _meta.toolCallId must be refused before env.ANTIGRAVITY_CONVERSATION_ID',
  );

  // Vector 4: unconsumed parent ptu-*.json colliding with subagent denied-*.json on identical (toolName, argsHash)
  // without _meta.toolCallId MUST fail closed on BOTH arrivals (first caller_unverified invalidating ptu-* while
  // preserving denied-*, second access_denied consuming denied-*) so a subagent can never impersonate main.
  const sharedSendArgs = { app: 'claude', target_id: claude.sessionId, message: 'shared args body', message_id: 'r5-p0-hijack-1' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'main-parent',
    toolCall: {
      id: 'call_parent_ptu_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sharedSendArgs },
    },
  }, hookEnv, ['--event=PreToolUse']);
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-v4',
      parentConversationId: 'main-parent',
      toolCall: {
        id: 'call_sub_hijack_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sharedSendArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  await assert.rejects(
    executeBridgeTool('send', sharedSendArgs, { ...baseAgCtx, metadata: {} }),
    err => err.reason === 'caller_unverified' && err.application === 'antigravity' && err.unidentified === undefined,
    'Vector 4: first ambiguous arrival without toolCallId must fail closed with caller_unverified and invalidate ptu-*',
  );
  assert.equal(claude.pipe.messages.length, msgsBefore);
  await assert.rejects(
    executeBridgeTool('send', sharedSendArgs, { ...baseAgCtx, metadata: {} }),
    isSubagentDenied,
    'Vector 4: second arrival without toolCallId must consume preserved denied-* and fail with access_denied',
  );
  assert.equal(claude.pipe.messages.length, msgsBefore);

  // Vector 5: empty / omitted conversationId + rootConversationId (top-level AND nested metadata) records denied-*.json and refuses!
  for (const emptyIdPayload of [
    {
      hookEventName: 'PreToolUse',
      conversationId: '',
      rootConversationId: 'main-parent',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'list_conversations', Arguments: listArgs } },
    },
    {
      hookEventName: 'PreToolUse',
      metadata: { root_conversation_id: 'main-parent' },
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'list_conversations', Arguments: listArgs } },
    },
  ]) {
    assert.equal(await runHookRaw(emptyIdPayload, hookEnv, ['--event=PreToolUse']), '');
    await assert.rejects(
      executeBridgeTool('list_conversations', listArgs, { ...baseAgCtx, metadata: {} }),
      isSubagentDenied,
      `empty conversationId + rootConversationId must record denial and refuse: ${JSON.stringify(emptyIdPayload)}`,
    );
  }

  // Bounded disk cap: pruneCallersDir caps denied-*.json files at <= 64 and rejects malformed records fail-closed.
  const capFixture = await nativeFixture(t);
  const capDir = path.join(capFixture.stateDir, 'antigravity-callers');
  const capNow = Date.now();
  const sampleHash = hashAntigravityArgs({ app: 'claude' });
  for (let i = 0; i < 75; i++) {
    recordDeniedAntigravityCall({
      stateDir: capFixture.stateDir,
      toolName: 'list_conversations',
      argsHash: sampleHash,
      now: capNow + i,
    });
  }
  const deniedCount = fs.readdirSync(capDir).filter(name => name.startsWith('denied-') && name.endsWith('.json')).length;
  assert.ok(deniedCount > 0 && deniedCount <= 64, `expected 1..64 denied-*.json files, got ${deniedCount}`);

  // Fresh malformed denied-*.json fails closed with state_unavailable.
  const badDeniedFile = path.join(capDir, `denied-${String(capNow + 100).padStart(13, '0')}-abcdef012345.json`);
  fs.writeFileSync(badDeniedFile, JSON.stringify({ schemaVersion: 1, recordedAt: capNow + 100 }));
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: capFixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'list_conversations',
      args: { app: 'claude' },
      now: capNow + 101,
    }),
    err => err.reason === 'state_unavailable',
  );
});

test('R5 P1-2: defaultStateDir honors Windows case-insensitive last-key env lookups for current and legacy state dir variables', async t => {
  const fixture = await nativeFixture(t);
  const fakeHome = path.join(fixture.root, 'home');
  const dirA = path.join(fixture.root, 'state-a');
  const dirB = path.join(fixture.root, 'state-b');
  const conflictDir = path.join(fixture.root, 'legacy-conflict');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(conflictDir, { recursive: true });

  // 1. Lowercase / mixed-case MULTI_AGENT_BRIDGE_STATE_DIR on a cloned env object is honored on win32.
  assert.equal(
    defaultStateDir({ homeDir: fakeHome, env: { multi_agent_bridge_state_dir: dirA }, platform: 'win32' }),
    fs.realpathSync.native(dirA),
  );

  // 2. Last-key wins when multiple case variants exist on a cloned env object.
  assert.equal(
    defaultStateDir({
      homeDir: fakeHome,
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dirA, Multi_Agent_Bridge_State_Dir: dirB },
      platform: 'win32',
    }),
    fs.realpathSync.native(dirB),
  );

  // 3. Clearing via empty last-key falls back to the default destination.
  assert.equal(
    defaultStateDir({
      homeDir: fakeHome,
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: dirA, multi_agent_bridge_state_dir: '' },
      platform: 'win32',
    }),
    path.resolve(path.join(fakeHome, '.local', 'share', 'multi-agent-bridge')),
  );

  // 4. Legacy conflict fence triggers on lowercase / mixed-case old variables in cloned win32 env objects.
  for (const legacyEnv of [
    { multi_agent_bridge_state_dir: dirA, claude_codex_bridge_state_dir: conflictDir },
    { multi_agent_bridge_state_dir: dirA, CoDeX_ClAuDe_BrIdGe_StAtE_dIr: conflictDir },
    { claude_codex_bridge_state_dir: conflictDir },
  ]) {
    assert.throws(
      () => defaultStateDir({ homeDir: fakeHome, env: legacyEnv, platform: 'win32' }),
      err => err.reason === 'state_unavailable',
      `expected state_unavailable legacy conflict fence for ${JSON.stringify(legacyEnv)}`,
    );
  }

  // 5. Last-key wins for legacy variable too (earlier conflicting value overridden by matching later case-variant key).
  assert.equal(
    defaultStateDir({
      homeDir: fakeHome,
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: dirA,
        CLAUDE_CODEX_BRIDGE_STATE_DIR: conflictDir,
        claude_codex_bridge_state_dir: dirA,
      },
      platform: 'win32',
    }),
    fs.realpathSync.native(dirA),
  );
});

test('R5 P2-3: getAntigravityHosts catch handlers in caller.mjs and index.mjs propagate signal cancellation and deadline', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  fs.writeFileSync(hostFile, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: 49995,
    generation: crypto.randomUUID(),
    token: 'a'.repeat(32),
    publishedAt: Date.now(),
    hosts: [],
  }));

  // 1. antigravityProvider.isRelevant propagates AbortError and CallDeadlineError instead of swallowing into true.
  for (const [label, reason, checkErr] of [
    ['AbortError', new DOMException('cancelled', 'AbortError'), err => err.name === 'AbortError'],
    ['CallDeadlineError', new CallDeadlineError(), err => err.code === 'BRIDGE_DEADLINE'],
  ]) {
    const ac = new AbortController();
    ac.abort(reason);
    await assert.rejects(
      antigravityProvider.isRelevant({ stateDir: fixture.stateDir, env: {} }, { signal: ac.signal }),
      checkErr,
      `isRelevant must rethrow ${label} from getAntigravityHosts`,
    );
  }

  // 2. resolveAntigravityCaller propagates AbortError / CallDeadlineError triggered during getAntigravityHosts!
  for (const [label, abortReason, checkErr] of [
    ['AbortError', new DOMException('cancelled mid-host-read', 'AbortError'), err => err.name === 'AbortError'],
    ['CallDeadlineError', new CallDeadlineError(), err => err.code === 'BRIDGE_DEADLINE'],
  ]) {
    const ac = new AbortController();
    const origLstatSync = fs.lstatSync;
    let tripped = false;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (!tripped && path.basename(String(target)) === 'antigravity-host.json') {
        tripped = true;
        ac.abort(abortReason);
        throw Object.assign(new Error('changed'), { code: 'HOST_CHANGED' });
      }
      return origLstatSync(target, opts);
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity.google/conversation_id': 'ag-cancel-caller' },
        env: {},
        signal: ac.signal,
        verify: false,
      }),
      checkErr,
      `resolveAntigravityCaller must rethrow ${label} from getAntigravityHosts`,
    );
    t.mock.restoreAll();
  }
});

test('R5 P2-4: DEAD_HOST_NOTICE fires once after clean ls_unreachable shutdown without leaving PSK on disk, and clears on new host start', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  const lsExitedFile = path.join(callersDir, 'ls-exited.json');

  // 1. Run real sidecar against an LS that switches to HTTP 401 -> triggers clean ls_unreachable shutdown.
  const csrfToken = `csrf-p2-4-${crypto.randomUUID()}`;
  let deny = false;
  const ls = http.createServer((_req, res) => {
    if (deny) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise(resolve => ls.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ls.close(resolve)));
  const lsAddress = `127.0.0.1:${ls.address().port}`;

  const sidecarDone = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    livenessIntervalMs: 30,
    livenessTimeoutMs: 500,
    livenessFailureLimit: 2,
  });

  const waitUp = Date.now() + 5_000;
  while (!fs.existsSync(hostFile) && Date.now() < waitUp) await delay(20);
  assert.equal(fs.existsSync(hostFile), true);

  deny = true;
  assert.equal(await sidecarDone, 0);

  // antigravity-host.json MUST be deleted (zero PSK on disk!), while minimal non-secret ls-exited.json exists.
  assert.equal(fs.existsSync(hostFile), false, 'ls_unreachable shutdown must still delete antigravity-host.json (no PSK on disk)');
  assert.equal(fs.existsSync(lsExitedFile), true, 'ls_unreachable shutdown must write ls-exited.json marker');
  const rawMarker = fs.readFileSync(lsExitedFile, 'utf8');
  const parsedMarker = JSON.parse(rawMarker);
  assert.deepEqual(Object.keys(parsedMarker).sort(), ['exitedAt', 'reason', 'schemaVersion']);
  assert.equal(parsedMarker.schemaVersion, 1);
  assert.equal(parsedMarker.reason, 'ls_unreachable');
  assert.equal(Number.isSafeInteger(parsedMarker.exitedAt) && parsedMarker.exitedAt > 0, true);
  assert.equal(rawMarker.includes(csrfToken), false);
  assert.equal(rawMarker.includes(lsAddress), false);
  assert.equal(hasFreshAntigravityCaller({ stateDir: fixture.stateDir }), false, 'ls-exited.json must not count as a fresh caller');

  // PreToolUse MUST emit "" and MUST NOT consume ls-exited.json!
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-p2-4',
      toolCall: { id: 'tc-p2-4', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} } },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(fs.existsSync(lsExitedFile), true, 'PreToolUse must never consume ls-exited.json');

  // First SessionStart consumes ls-exited.json and emits DEAD_HOST_NOTICE once!
  const firstNotice = JSON.parse(await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-p2-4' }, hookEnv));
  assert.match(firstNotice.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Antigravity bridge host exited/i);
  assert.equal(fs.existsSync(lsExitedFile), false, 'ls-exited.json must be atomically removed once notified');

  // Second invocation emits "{}\n".
  assert.equal(await runHookRaw({ hookEventName: 'PreInvocation', conversationId: 'ag-p2-4' }, hookEnv), '{}\n');

  // 2. Starting a new host cleans up any unconsumed ls-exited.json, and a clean SIGTERM/close does NOT recreate it!
  deny = false;
  const sidecarDone2 = runAntigravityHostSidecar({
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    },
    argv: [],
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    livenessIntervalMs: 30,
    livenessTimeoutMs: 500,
    livenessFailureLimit: 2,
  });
  const waitUp2 = Date.now() + 5_000;
  while (!fs.existsSync(hostFile) && Date.now() < waitUp2) await delay(20);
  deny = true;
  assert.equal(await sidecarDone2, 0);
  assert.equal(fs.existsSync(lsExitedFile), true);

  deny = false;
  const newHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress,
    csrfToken,
    env: {},
  });
  assert.equal(fs.existsSync(lsExitedFile), false, 'registering a new host must clear stale ls-exited.json');
  await newHost.close();
  assert.equal(fs.existsSync(lsExitedFile), false, 'normal non-ls_unreachable close must not write ls-exited.json');
  assert.equal(await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-p2-4' }, hookEnv), '{}\n');
});

test('R6 P1-1: concurrent main + subagent calls never invert authorization, keep list_conversations fail-closed, and disambiguate via exact toolCallId', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
  const baseAgCtx = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    antigravityClient: true,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const countPrefix = prefix => (
    fs.existsSync(callersDir)
      ? fs.readdirSync(callersDir).filter(name => name.startsWith(prefix) && name.endsWith('.json')).length
      : 0
  );
  const isAmbiguousSubagentCollision = err => (
    err.reason === 'caller_unverified' &&
    err.application === 'antigravity' &&
    err.unidentified === undefined &&
    /Multiple concurrent Antigravity tool calls matched the same arguments, including a blocked subagent call/i.test(err.message)
  );
  const isSubagentDenied = err => err.reason === 'access_denied' && err.subagent === true && err.unidentified === undefined;

  // Scenario 1a: Concurrent main (ptu-*) + subagent (denied-*) with identical (list_conversations, argsHash) and NO _meta.toolCallId.
  // First arrival throws caller_unverified WITHOUT unidentified:true (so list_conversations stays fail-closed!),
  // invalidates ptu-* while leaving denied-* intact; second arrival consumes denied-* and gets access_denied.
  const listArgs = { app: 'claude' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'main-r6-1',
    toolCall: {
      id: 'tc-main-list-r6',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge', ToolName: 'list_conversations', Arguments: listArgs },
    },
  }, hookEnv, ['--event=PreToolUse']);
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-r6-1',
      parentConversationId: 'main-r6-1',
      toolCall: {
        id: 'tc-sub-list-r6',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'list_conversations', Arguments: listArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(countPrefix('ptu-'), 1);
  assert.equal(countPrefix('denied-'), 1);

  await assert.rejects(
    executeBridgeTool('list_conversations', listArgs, { ...baseAgCtx, metadata: {} }),
    isAmbiguousSubagentCollision,
    'first concurrent arrival on list_conversations must fail closed with caller_unverified (not unidentified)',
  );
  assert.equal(countPrefix('ptu-'), 0, 'first ambiguous arrival must invalidate competing ptu-*');
  assert.equal(countPrefix('denied-'), 1, 'first ambiguous arrival must keep denied-* intact');

  await assert.rejects(
    executeBridgeTool('list_conversations', listArgs, { ...baseAgCtx, metadata: {} }),
    isSubagentDenied,
    'second arrival must consume preserved denied-* and get access_denied',
  );
  assert.equal(countPrefix('ptu-'), 0);
  assert.equal(countPrefix('denied-'), 0);

  // Scenario 1b: Same concurrent race on send — regardless of arrival order, 0 messages are delivered (subagent NEVER impersonates main!).
  const sendArgs = { app: 'claude', target_id: claude.sessionId, message: 'r6 concurrent send', message_id: 'r6-p1-1-send' };
  const msgsBefore = claude.pipe.messages.length;
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'main-r6-1',
    toolCall: {
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sendArgs },
    },
  }, hookEnv, ['--event=PreToolUse']);
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-r6-1',
      parentConversationId: 'main-r6-1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sendArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  await assert.rejects(
    executeBridgeTool('send', sendArgs, { ...baseAgCtx, metadata: {} }),
    isAmbiguousSubagentCollision,
  );
  assert.equal(countPrefix('ptu-'), 0);
  assert.equal(countPrefix('denied-'), 1);
  assert.equal(claude.pipe.messages.length, msgsBefore);
  await assert.rejects(
    executeBridgeTool('send', sendArgs, { ...baseAgCtx, metadata: {} }),
    isSubagentDenied,
  );
  assert.equal(countPrefix('denied-'), 0);
  assert.equal(claude.pipe.messages.length, msgsBefore, 'subagent must never impersonate main');

  // Scenario 2: Main call WITH _meta.toolCallId matching ptu-* alongside a subagent denied-* lacking toolCallId.
  // Main succeeds via exact toolCallId match, leaving denied-* intact so the subagent call next gets access_denied!
  const disambigSendArgs = { app: 'claude', target_id: claude.sessionId, message: 'r6 exact id send', message_id: 'r6-p1-1-exact' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'main-r6-2',
    toolCall: {
      id: 'tc-main-exact-r6',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: disambigSendArgs },
    },
  }, hookEnv, ['--event=PreToolUse']);
  assert.equal(
    await runHookRaw({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-r6-2',
      parentConversationId: 'main-r6-2',
      toolCall: {
        // Deliberately omit toolCall.id so denied-*.json lacks toolCallId.
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: disambigSendArgs },
      },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(countPrefix('ptu-'), 1);
  assert.equal(countPrefix('denied-'), 1);

  const mainSent = await executeBridgeTool('send', disambigSendArgs, {
    ...baseAgCtx,
    metadata: { 'antigravity.google/tool_call_id': 'tc-main-exact-r6' },
  });
  assert.equal(mainSent.delivery.status, 'submitted');
  assert.deepEqual(mainSent.delivery.from, { app: 'antigravity', id: 'main-r6-2' });
  assert.equal(countPrefix('ptu-'), 0, 'main call claimed its exact toolCallId ptu-*');
  assert.equal(countPrefix('denied-'), 1, 'unrelated subagent denied-* lacking toolCallId must stay intact');

  await assert.rejects(
    executeBridgeTool('send', disambigSendArgs, { ...baseAgCtx, metadata: {} }),
    isSubagentDenied,
    'subagent call after main exact-ID match must still be denied via preserved denied-*',
  );
  assert.equal(countPrefix('denied-'), 0);

  // Scenario 2b: Same exact-toolCallId disambiguation under env-only ANTIGRAVITY_CONVERSATION_ID (allowHookStore = false).
  const now = Date.now();
  const listHash = hashAntigravityArgs(listArgs);
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    event: 'PreToolUse',
    conversationId: 'main-r6-env',
    toolCallId: 'tc-env-exact-r6',
    toolName: 'list_conversations',
    argsHash: listHash,
    now,
  });
  recordDeniedAntigravityCall({
    stateDir: fixture.stateDir,
    toolName: 'list_conversations',
    argsHash: listHash,
    now: now + 1,
  });
  const envResolved = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { toolCallId: 'tc-env-exact-r6' },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'main-r6-env' },
    toolName: 'list_conversations',
    args: listArgs,
    now: now + 2,
  });
  assert.equal(envResolved.conversationId, 'main-r6-env');
  assert.equal(countPrefix('denied-'), 1);
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { ANTIGRAVITY_CONVERSATION_ID: 'main-r6-env' },
      toolName: 'list_conversations',
      args: listArgs,
      now: now + 3,
    }),
    isSubagentDenied,
  );
  assert.equal(countPrefix('denied-'), 0);
});

test('R6 P2-3: probeAntigravityHost and doctor() classify readRawHosts state_busy as warning with facts-only detail and retry next_action', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const repairVerbRe = /\b(?:retry|restart|relaunch|open|run|install|start|stop|enable|check)\b/i;
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(fixture.stateDir, 'antigravity-host.json'), JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    port: 49997,
    generation: crypto.randomUUID(),
    token: 'd'.repeat(32),
    publishedAt: Date.now(),
    hosts: [],
  }));

  // Simulate persistent HOST_CHANGED on antigravity-host.json only so readRawHosts exhausts retries and throws state_busy.
  const origOpenSync = fs.openSync;
  const origCloseSync = fs.closeSync;
  const origFstatSync = fs.fstatSync;
  const hostFds = new Set();
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = origOpenSync(target, ...args);
    if (path.basename(String(target)) === 'antigravity-host.json') hostFds.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    hostFds.delete(fd);
    return origCloseSync(fd);
  });
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    const stat = origFstatSync(fd, opts);
    if (!hostFds.has(fd)) return stat;
    return {
      ...stat,
      isFile: () => true,
      isSymbolicLink: () => false,
      size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
    };
  });

  const probe = await probeAntigravityHost({
    stateDir: fixture.stateDir,
    env: {},
    signal: new AbortController().signal,
  });
  assert.equal(probe.reachable, false);
  assert.equal(probe.reason, 'state_busy');
  assert.equal(probe.hostState, 'state_busy');
  assert.equal(probe.detail, 'The Antigravity host registry was temporarily busy.');
  assert.doesNotMatch(probe.detail, repairVerbRe, 'probeAntigravityHost state_busy detail must contain zero repair verbs');

  // Direct antigravityProvider.doctor() treats state_busy as warning (even for Antigravity callers!) with Retry next_action.
  for (const who of [
    { kind: 'antigravity', conversationId: 'ag-busy-r6' },
    { kind: 'claude', endpoint: { sessionId: claude.sessionId } },
  ]) {
    const report = await antigravityProvider.doctor(
      { signal: new AbortController().signal },
      { stateDir: fixture.stateDir, env: {}, antigravity: { probe: async () => probe } },
      { who },
    );
    const hostCheck = report.checks.find(c => c.name === 'antigravity_host');
    assert.equal(hostCheck?.status, 'warning', `state_busy must be warning for caller kind=${who.kind}`);
    assert.equal(hostCheck?.reason, 'state_busy');
    assert.equal(hostCheck?.detail, 'The Antigravity host registry was temporarily busy.');
    assert.doesNotMatch(hostCheck?.detail ?? '', repairVerbRe, 'check.detail must contain zero repair verbs');
    assert.deepEqual(report.diagnosis, { reason: 'state_busy', next_action: 'Retry the same call.' });
  }

  // End-to-end bridge_doctor with live readRawHosts state_busy reports warning + Retry next_action + clean detail.
  const doc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    metadata: { 'antigravity.google/conversation_id': 'ag-busy-e2e' },
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  t.mock.restoreAll();
  const agHostCheck = doc.checks.find(c => c.name === 'antigravity_host');
  const agHostIssue = doc.issues.find(i => i.check === 'antigravity_host');
  assert.equal(agHostCheck?.status, 'warning');
  assert.equal(agHostIssue?.status, 'warning');
  assert.equal(agHostIssue?.reason, 'state_busy');
  assert.equal(agHostCheck?.detail, 'The Antigravity host registry was temporarily busy.');
  assert.doesNotMatch(agHostCheck?.detail ?? '', repairVerbRe);
  assert.deepEqual(doc.diagnosis, { reason: 'state_busy', next_action: 'Retry the same call.' });
});

test('R6 P2-4: resolveHookStateDir preserves pinned state dir on Windows when duplicate-case env keys override MULTI_AGENT_BRIDGE_STATE_DIR with empty string', async t => {
  const fixture = await nativeFixture(t);
  const pinnedDir = path.join(fixture.root, 'hook-pinned-state');
  const staleDir = path.join(fixture.root, 'hook-stale-state');
  const overrideDir = path.join(fixture.root, 'hook-override-state');
  const fakeHome = path.join(fixture.root, 'hook-home');
  for (const dir of [pinnedDir, staleDir, overrideDir, fakeHome]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const configUrl = path.join(fixture.root, 'mcp-source-r6-p2-4.json');
  fs.writeFileSync(configUrl, JSON.stringify({
    mcpServers: {
      'multi-agent-bridge': {
        env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedDir },
      },
    },
  }));

  // 1. Canonical MULTI_AGENT_BRIDGE_STATE_DIR followed by empty lowercase override must fall back to pinnedDir (not default home!).
  assert.equal(
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-win-pinned-1' },
      { MULTI_AGENT_BRIDGE_STATE_DIR: staleDir, multi_agent_bridge_state_dir: '', USERPROFILE: fakeHome, HOME: fakeHome },
      [],
      { configUrl, platform: 'win32' },
    ),
    '{}\n',
  );
  assert.equal(lookupAntigravityCaller({ stateDir: pinnedDir, allowSessionFallback: true })?.conversationId, 'ag-win-pinned-1');
  assert.equal(lookupAntigravityCaller({ stateDir: staleDir, allowSessionFallback: true }), null);
  assert.equal(fs.existsSync(path.join(fakeHome, '.local', 'share', 'multi-agent-bridge')), false);

  // 2. Single empty lowercase key also falls back to pinnedDir (and works for subagent PreToolUse denied-*.json too).
  const sendArgs = { app: 'claude', target_id: 'c1', message: 'pinned denial' };
  assert.equal(
    await runHookRaw(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'sub-win-pinned',
        parentConversationId: 'ag-win-pinned-1',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: sendArgs } },
      },
      { multi_agent_bridge_state_dir: '', USERPROFILE: fakeHome, HOME: fakeHome },
      ['--event=PreToolUse'],
      { configUrl, platform: 'win32' },
    ),
    '',
  );
  const pinnedDenied = fs.readdirSync(path.join(pinnedDir, 'antigravity-callers')).filter(name => name.startsWith('denied-'));
  assert.equal(pinnedDenied.length, 1, 'subagent PreToolUse denial must land in pinned state dir');

  // 3. Non-empty mixed-case last-key override still beats pinnedDir.
  assert.equal(
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-win-override-1' },
      { MULTI_AGENT_BRIDGE_STATE_DIR: staleDir, Multi_Agent_Bridge_State_Dir: overrideDir, USERPROFILE: fakeHome, HOME: fakeHome },
      [],
      { configUrl, platform: 'win32' },
    ),
    '{}\n',
  );
  assert.equal(lookupAntigravityCaller({ stateDir: overrideDir, allowSessionFallback: true })?.conversationId, 'ag-win-override-1');
});

test('R6v2 P1-1 / P1-2 / P2-1 / P2-2: denial claim-race fails closed, exact toolCallId claim-race never falls through to env/unidentified, args null/undefined hash symmetrically, and >256-char toolCallId normalizes consistently', async t => {
  // 1. R6v2 P1-1: Concurrent denial claim exhaustion fails closed with caller_unverified (no unidentified: true, no ses-*/env impersonation).
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const args = { app: 'claude' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: 'conv-main-p1', event: 'SessionStart', now });
    recordDeniedAntigravityCall({ stateDir: fixture.stateDir, toolName: 'list_conversations', argsHash, now: now + 1 });

    // Simulate a concurrent winner claiming denied-*.json right before claimPtuFile's fs.renameSync runs.
    const origRename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(String(from)).startsWith('denied-')) {
        fs.unlinkSync(from);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return origRename(from, to);
    });
    try {
      await assert.rejects(
        resolveAntigravityCaller({
          stateDir: fixture.stateDir,
          env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-main-p1' },
          toolName: 'list_conversations',
          args,
          now: now + 5,
        }),
        err => err.reason === 'caller_unverified' && err.unidentified !== true,
      );
    } finally { mock.mock.restore(); }
  }

  // 2. R6v2 P1-2: Exact toolCallId claim race (both allowHookStore=true and env-only) runs denial check and never falls through to env or unidentified:true.
  for (const [label, env, withDenial] of [
    ['allowHookStore + env + no denial', { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-main-p2' }, false],
    ['env-only + denial', { ANTIGRAVITY_CONVERSATION_ID: 'conv-main-p2' }, true],
    ['allowHookStore + no env + no denial', { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' }, false],
  ]) {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const args = { app: 'claude', target_id: 'c1', message: 'race-check' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-main-p2',
      toolCallId: 'tc-race-1',
      toolName: 'send',
      argsHash,
      event: 'PreToolUse',
      now,
    });
    if (withDenial) {
      recordDeniedAntigravityCall({ stateDir: fixture.stateDir, toolName: 'send', argsHash, now: now + 1 });
    }
    const origRename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(String(from)).startsWith('ptu-')) {
        fs.unlinkSync(from);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return origRename(from, to);
    });
    try {
      await assert.rejects(
        resolveAntigravityCaller({
          stateDir: fixture.stateDir,
          metadata: { 'antigravity.google/tool_call_id': 'tc-race-1' },
          env,
          toolName: 'send',
          args,
          now: now + 5,
        }),
        err => (withDenial ? err.reason === 'access_denied' : err.reason === 'caller_unverified') && err.unidentified !== true,
        `expected fail-closed on exact toolCallId race (${label})`,
      );
    } finally { mock.mock.restore(); }
  }

  // 3. R6v2 P2-1: args === null and args === undefined hash identically to {} for both denial matching and main ptu-*.json matching.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const emptyHash = hashAntigravityArgs({});
    recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: 'conv-main-null', event: 'SessionStart', now });
    recordDeniedAntigravityCall({ stateDir: fixture.stateDir, toolName: 'bridge_doctor', argsHash: emptyHash, now: now + 1 });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-main-null' },
        toolName: 'bridge_doctor',
        args: null,
        now: now + 5,
      }),
      err => err.reason === 'access_denied',
      'subagent args:null must match empty-object denial hash',
    );

    // Main call with args:undefined consumes its {} ptu-*.json cleanly on list_deliveries.
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-main-undef',
      toolName: 'list_deliveries',
      argsHash: emptyHash,
      event: 'PreToolUse',
      now: now + 10,
    });
    const resolved = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'list_deliveries',
      args: undefined,
      now: now + 15,
    });
    assert.equal(resolved.conversationId, 'conv-main-undef');
    assert.equal(resolved.source, 'hook');
    const remainingPtu = fs.readdirSync(path.join(fixture.stateDir, 'antigravity-callers')).filter(name => name.startsWith('ptu-'));
    assert.deepEqual(remainingPtu, []);
  }

  // 4. R6v2 P2-2: >256-char toolCallId normalizes consistently across recordDeniedAntigravityCall, metaToolCallId, and lookup.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const longId = `tc-${'x'.repeat(300)}`;
    recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: 'conv-main-long', event: 'SessionStart', now });
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: longId,
      toolName: 'bridge_doctor',
      argsHash: hashAntigravityArgs({}),
      now: now + 1,
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity.google/tool_call_id': longId },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-main-long' },
        toolName: 'bridge_doctor',
        args: {},
        now: now + 5,
      }),
      err => err.reason === 'access_denied',
      '>256-char toolCallId must match truncated denied-*.json record',
    );
  }
});

test('R7-4/R7-5/R7-10/R7-11/R7-12: _meta conversation_id & unmatched toolCallId denial enforcement, plugin tool prefixes, subagent hook auto-start guard, and doctor OpenCode guidance', async t => {
  const isSubagentDenied = err => err?.reason === 'access_denied' && err?.subagent === true;
  const allFourTools = [
    ['send', { app: 'codex', target_id: 'thread-1', message: 'hi' }],
    ['list_deliveries', { limit: 10 }],
    ['list_conversations', { app: 'codex' }],
    ['bridge_doctor', {}],
  ];

  // 1. R7-4: Subagent PreToolUse denied-*.json blocks ALL 4 bridge tools even when _meta supplies conversation_id
  //    (both WITHOUT a live LS host and WITH a live LS host where _meta carries a main conversation ID).
  {
    const fixture = await nativeFixture(t);
    const csrfToken = `csrf-r7-4-${crypto.randomUUID()}`;
    const mainId = 'ag-r7-main-host';
    const ls = await mockLsServer(t, {
      csrfToken,
      conversations: new Map([
        [mainId, { id: mainId, annotations: { title: 'Main Conv' }, state: { runState: 'RUN_STATE_IDLE' } }],
      ]),
    });

    for (const withLiveHost of [false, true]) {
      let host;
      const runStateDir = path.join(fixture.root, withLiveHost ? 'r7-4-with-host' : 'r7-4-no-host');
      fs.mkdirSync(runStateDir, { recursive: true, mode: 0o700 });
      if (withLiveHost) {
        host = await startAntigravityHostServer({ stateDir: runStateDir, lsAddress: ls.lsAddress, csrfToken, env: {} });
        t.after(() => host.close());
      }
      for (const [toolName, args] of allFourTools) {
        await invokeCallerHook({
          hookEventName: 'PreToolUse',
          conversationId: 'ag-r7-sub-1',
          parentConversationId: mainId,
          toolCall: { name: `multi-agent-bridge_multi-agent-bridge__${toolName}`, arguments: args },
        }, { MULTI_AGENT_BRIDGE_STATE_DIR: runStateDir, MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST: 'off' });

        await assert.rejects(
          resolveAntigravityCaller({
            stateDir: runStateDir,
            metadata: { 'antigravity.google/conversation_id': mainId },
            env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
            toolName,
            args,
            now: Date.now() + 50,
          }),
          isSubagentDenied,
          `subagent denied-*.json must block _meta conversation_id for ${toolName} (withLiveHost=${withLiveHost})`,
        );
      }
      if (host) await host.close();
    }

    // Also verify competing ptu-*.json is NOT silently consumed by reconcileMetaHookEntry Step 2 before denial collision check!
    const collisionDir = path.join(fixture.root, 'r7-4-collision');
    fs.mkdirSync(collisionDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const args = { app: 'codex', target_id: 't-coll', message: 'same' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({
      stateDir: collisionDir,
      conversationId: mainId,
      toolName: 'send',
      argsHash,
      event: 'PreToolUse',
      now,
    });
    recordDeniedAntigravityCall({
      stateDir: collisionDir,
      toolName: 'send',
      argsHash,
      now: now + 1,
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: collisionDir,
        metadata: { 'antigravity.google/conversation_id': mainId },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'send',
        args,
        now: now + 5,
      }),
      err => err.reason === 'caller_unverified',
      'competing ptu + denied-*.json with _meta conversation_id must fail closed with caller_unverified before Step 2',
    );
    const remainingDenied = fs.readdirSync(path.join(collisionDir, 'antigravity-callers')).filter(n => n.startsWith('denied-'));
    assert.equal(remainingDenied.length, 1, 'denied-*.json must remain in place after invalidating competing ptu');

    // Exact toolCallId race on source === 'meta': runs consumeMatchingDeniedCall -> throws subagentDenied if denied,
    // or caller_unverified WITHOUT unidentified: true if not denied.
    for (const withDenial of [false, true]) {
      const raceDir = path.join(fixture.root, `r7-4-meta-race-${withDenial}`);
      fs.mkdirSync(raceDir, { recursive: true, mode: 0o700 });
      recordAntigravityCaller({
        stateDir: raceDir,
        conversationId: mainId,
        toolCallId: 'tc-meta-race',
        toolName: 'send',
        argsHash,
        event: 'PreToolUse',
        now,
      });
      if (withDenial) {
        recordDeniedAntigravityCall({ stateDir: raceDir, toolName: 'send', argsHash, now: now + 1 });
      }
      const origRename = fs.renameSync;
      const mock = t.mock.method(fs, 'renameSync', (from, to) => {
        if (path.basename(String(from)).startsWith('ptu-')) {
          fs.unlinkSync(from);
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return origRename(from, to);
      });
      try {
        await assert.rejects(
          resolveAntigravityCaller({
            stateDir: raceDir,
            metadata: { 'antigravity.google/conversation_id': mainId, 'antigravity.google/tool_call_id': 'tc-meta-race' },
            env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
            toolName: 'send',
            args,
            now: now + 5,
          }),
          err => (withDenial ? isSubagentDenied(err) : err.reason === 'caller_unverified') && err.unidentified !== true,
          `source=meta exact toolCallId race must fail closed (withDenial=${withDenial})`,
        );
      } finally {
        mock.mock.restore();
      }
    }
  }

  // 2. R7-5: Unmatched _meta.toolCallId cannot evade an ID-less denied-*.json across all 4 tools,
  //    while a legitimate main call matching its own ptu-*.json by toolCallId still succeeds!
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const mainId = 'ag-r7-5-main';
    recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: mainId, event: 'SessionStart', now });

    for (const [toolName, args] of allFourTools) {
      const argsHash = hashAntigravityArgs(args);
      recordDeniedAntigravityCall({
        stateDir: fixture.stateDir,
        toolName,
        argsHash,
        now: now + 1,
      });

      // Unmatched _meta.toolCallId (with env fallback) must still hit ID-less denied-*.json!
      await assert.rejects(
        resolveAntigravityCaller({
          stateDir: fixture.stateDir,
          metadata: { 'antigravity.google/tool_call_id': `tc-spoof-${toolName}` },
          env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: mainId },
          toolName,
          args,
          now: now + 5,
        }),
        isSubagentDenied,
        `unmatched _meta.toolCallId must not evade ID-less denied-*.json for ${toolName}`,
      );

      // Re-record ID-less denial and verify unmatched _meta.toolCallId WITH _meta.conversation_id also fails!
      recordDeniedAntigravityCall({
        stateDir: fixture.stateDir,
        toolName,
        argsHash,
        now: now + 6,
      });
      await assert.rejects(
        resolveAntigravityCaller({
          stateDir: fixture.stateDir,
          metadata: {
            'antigravity.google/conversation_id': mainId,
            'antigravity.google/tool_call_id': `tc-spoof2-${toolName}`,
          },
          env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
          toolName,
          args,
          now: now + 10,
        }),
        isSubagentDenied,
        `unmatched _meta.toolCallId + conversation_id must not evade ID-less denied-*.json for ${toolName}`,
      );

      // Meanwhile, a valid main call whose toolCallId matches its OWN ptu-*.json STILL SUCCEEDS
      // even when a subagent's ID-less denied-*.json with the exact same (toolName, argsHash) exists!
      recordDeniedAntigravityCall({
        stateDir: fixture.stateDir,
        toolName,
        argsHash,
        now: now + 11,
      });
      recordAntigravityCaller({
        stateDir: fixture.stateDir,
        conversationId: mainId,
        toolCallId: `tc-main-real-${toolName}`,
        toolName,
        argsHash,
        event: 'PreToolUse',
        now: now + 12,
      });
      const validMeta = await resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {
          'antigravity.google/conversation_id': mainId,
          'antigravity.google/tool_call_id': `tc-main-real-${toolName}`,
        },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName,
        args,
        now: now + 15,
      });
      assert.equal(validMeta.conversationId, mainId);
      assert.equal(validMeta.source, 'meta');

      // And hook-only main call with its own matching toolCallId also succeeds!
      recordAntigravityCaller({
        stateDir: fixture.stateDir,
        conversationId: mainId,
        toolCallId: `tc-main-hook-${toolName}`,
        toolName,
        argsHash,
        event: 'PreToolUse',
        now: now + 16,
      });
      const validHook = await resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity.google/tool_call_id': `tc-main-hook-${toolName}` },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName,
        args,
        now: now + 20,
      });
      assert.equal(validHook.conversationId, mainId);
      assert.equal(validHook.source, 'hook');
    }
  }

  // 3. R7-10: ALLOWED_TOOL_PREFIXES covers <server>__ and mcp__<server>__ for every BRIDGE_SERVER_NAMES entry.
  for (const server of BRIDGE_SERVER_NAMES) {
    for (const [tool] of allFourTools) {
      assert.equal(normalizeBridgeToolName(`${server}__${tool}`), tool, `expected ${server}__${tool} -> ${tool}`);
      assert.equal(normalizeBridgeToolName(`mcp__${server}__${tool}`), tool, `expected mcp__${server}__${tool} -> ${tool}`);
    }
  }
  assert.equal(normalizeBridgeToolName('multi-agent-bridge_other__send'), null, 'unknown server prefix must be rejected');
  assert.equal(normalizeBridgeToolName('evil_multi-agent-bridge__send'), null, 'foreign server prefix must be rejected');

  // 4. R7-11: Subagent SessionStart / PreInvocation hooks NEVER write autostart-*.lock or spawn antigravity-host.mjs!
  {
    const fixture = await nativeFixture(t);
    let spawns = 0;
    const fakeSpawn = () => { spawns++; return { on() {}, unref() {} }; };
    const lsEnv = {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-r7-11',
    };

    for (const hookEventName of ['SessionStart', 'PreInvocation']) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const run = runAntigravityCallerHook({ stdin, stdout, env: lsEnv, spawnImpl: fakeSpawn });
      stdin.end(JSON.stringify({
        hookEventName,
        conversationId: 'ag-sub-autostart',
        parentConversationId: 'ag-main-autostart',
      }));
      await run;
    }
    assert.equal(spawns, 0, 'subagent SessionStart/PreInvocation hooks must never spawn antigravity-host.mjs');
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const autoStartLocks = fs.existsSync(callersDir)
      ? fs.readdirSync(callersDir).filter(name => name.startsWith('autostart-'))
      : [];
    assert.deepEqual(autoStartLocks, [], 'subagent hooks must never write autostart-*.lock');

    // Main SessionStart hook with the same env DOES auto-start!
    const mainStdin = new PassThrough();
    const mainStdout = new PassThrough();
    const mainRun = runAntigravityCallerHook({ stdin: mainStdin, stdout: mainStdout, env: lsEnv, spawnImpl: fakeSpawn });
    mainStdin.end(JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'ag-main-autostart' }));
    await mainRun;
    assert.equal(spawns, 1, 'main SessionStart hook must still auto-start antigravity-host.mjs');
  }

  // 5. R7-12: antigravityProvider.doctor default diagnosis.next_action includes OpenCode alongside Claude Code and Codex.
  {
    const fixture = await nativeFixture(t);
    const doc = await antigravityProvider.doctor(
      { signal: undefined },
      { stateDir: fixture.stateDir, env: {} },
      { who: { kind: 'codex', id: 't-doc' } },
    );
    assert.equal(doc.diagnosis?.reason, 'route_unavailable');
    assert.match(doc.diagnosis?.next_action ?? '', /Claude Code, Codex, OpenCode, and DeepSeek Harness/);
  }
});

test('R8-1 & R8-2: exact-ID subagent denial strips toolName/argsHash without poisoning ID-less main calls, and Step 1/Step 2 claim races fail closed', async t => {
  const isSubagentDenied = err => err?.reason === 'access_denied' && err?.subagent === true;

  // 1a. Distinct non-empty toolCallId does not collide with another call's denied-*.json;
  // 1b. Exact-ID denial in metaToolCallId (resolveAntigravityCaller) strips toolName/argsHash in place
  //     so a follow-up main call with NO tool_call_id succeeds while exact-ID retries stay denied.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const args = { app: 'claude', target_id: 'claude-1', message: 'hello' };
    const argsHash = hashAntigravityArgs(args);
    const env = { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-main-r8-1' };

    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-sub-exact-1',
      toolName: 'send',
      argsHash,
      now,
    });

    // Distinct non-empty toolCallId is provably a different call and succeeds.
    const unrelated = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env,
      toolName: 'send',
      args,
      metadata: { 'antigravity.google/tool_call_id': 'tc-main-other-1' },
      now: now + 1,
    });
    assert.equal(unrelated.conversationId, 'ag-main-r8-1');

    // Exact-ID subagent rejection strips toolName & argsHash atomically while keeping toolCallId & recordedAt.
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env,
        toolName: 'send',
        args,
        metadata: { 'antigravity.google/tool_call_id': 'tc-sub-exact-1' },
        now: now + 2,
      }),
      isSubagentDenied,
    );

    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const deniedFiles = fs.readdirSync(callersDir).filter(name => name.startsWith('denied-'));
    assert.equal(deniedFiles.length, 1);
    const rewritten = JSON.parse(fs.readFileSync(path.join(callersDir, deniedFiles[0]), 'utf8'));
    assert.equal(rewritten.toolCallId, 'tc-sub-exact-1');
    assert.equal(rewritten.recordedAt, now);
    assert.equal(Object.hasOwn(rewritten, 'toolName'), false, 'toolName must be stripped after exact-ID denial');
    assert.equal(Object.hasOwn(rewritten, 'argsHash'), false, 'argsHash must be stripped after exact-ID denial');

    // Retrying the exact denied call ID is still rejected!
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env,
        toolName: 'send',
        args,
        metadata: { 'antigravity.google/tool_call_id': 'tc-sub-exact-1' },
        now: now + 3,
      }),
      isSubagentDenied,
    );

    // Follow-up main call with NO tool_call_id succeeds (no 30s poisoning)!
    const followUpMain = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env,
      toolName: 'send',
      args,
      metadata: {},
      now: now + 4,
    });
    assert.equal(followUpMain.conversationId, 'ag-main-r8-1');
  }

  // 1c. Exact-ID denial in direct lookupAntigravityCaller also strips toolName/argsHash (when consume:true)
  //     and preserves the file when consume:false.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const argsHash = hashAntigravityArgs({ limit: 5 });
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-sub-lookup-1',
      toolName: 'list_deliveries',
      argsHash,
      now,
    });
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const deniedFile = path.join(callersDir, fs.readdirSync(callersDir).find(name => name.startsWith('denied-')));

    assert.throws(
      () => lookupAntigravityCaller({
        stateDir: fixture.stateDir,
        toolCallId: 'tc-sub-lookup-1',
        toolName: 'list_deliveries',
        argsHash,
        now: now + 1,
        consume: false,
      }),
      isSubagentDenied,
    );
    const beforeConsume = JSON.parse(fs.readFileSync(deniedFile, 'utf8'));
    assert.equal(beforeConsume.toolName, 'list_deliveries', 'consume:false must not mutate denied-*.json');

    assert.throws(
      () => lookupAntigravityCaller({
        stateDir: fixture.stateDir,
        toolCallId: 'tc-sub-lookup-1',
        toolName: 'list_deliveries',
        argsHash,
        now: now + 2,
        consume: true,
      }),
      isSubagentDenied,
    );
    const afterConsume = JSON.parse(fs.readFileSync(deniedFile, 'utf8'));
    assert.equal(afterConsume.toolCallId, 'tc-sub-lookup-1');
    assert.equal(Object.hasOwn(afterConsume, 'toolName'), false);
    assert.equal(Object.hasOwn(afterConsume, 'argsHash'), false);

    // Follow-up ID-less lookup with a fresh main PreToolUse entry succeeds.
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-main-lookup-ok',
      toolName: 'list_deliveries',
      argsHash,
      event: 'PreToolUse',
      now: now + 3,
    });
    const matched = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolName: 'list_deliveries',
      argsHash,
      now: now + 4,
      allowSessionFallback: false,
    });
    assert.deepEqual(matched, { conversationId: 'ag-main-lookup-ok', match: 'toolArgs' });
  }

  // 2a. Step 2 toolArgs claim race fails closed with caller_unverified (WITHOUT unidentified:true)
  //     and never falls through to Step 3 session or ANTIGRAVITY_CONVERSATION_ID!
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const args = { app: 'claude' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-session-owner',
      event: 'SessionStart',
      now,
    });
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-step2-owner',
      toolName: 'list_conversations',
      argsHash,
      event: 'PreToolUse',
      now: now + 1,
    });

    const realRename = fs.renameSync;
    const mockRename = t.mock.method(fs, 'renameSync', function (src, dst) {
      if (typeof src === 'string' && path.basename(src).startsWith('ptu-')) {
        throw Object.assign(new Error('already claimed'), { code: 'ENOENT' });
      }
      return realRename.call(this, src, dst);
    });
    try {
      assert.throws(
        () => lookupAntigravityCaller({
          stateDir: fixture.stateDir,
          toolName: 'list_conversations',
          argsHash,
          now: now + 2,
          allowSessionFallback: true,
        }),
        err => err?.reason === 'caller_unverified' && err?.unidentified !== true,
        'Step 2 claim race in lookupAntigravityCaller must throw caller_unverified without falling through to Step 3',
      );
      await assert.rejects(
        resolveAntigravityCaller({
          stateDir: fixture.stateDir,
          env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-env-fallback' },
          toolName: 'list_conversations',
          args,
          metadata: {},
          now: now + 3,
          allowSessionFallback: true,
        }),
        err => err?.reason === 'caller_unverified' && err?.unidentified !== true,
        'Step 2 claim race in resolveAntigravityCaller must fail closed without ANTIGRAVITY_CONVERSATION_ID fallback',
      );
    } finally {
      mockRename.mock.restore();
    }
  }

  // 2b. Step 1 toolCallId claim race fails closed in resolveAntigravityCaller (even with ANTIGRAVITY_CONVERSATION_ID set)
  //     and in lookupAntigravityCaller({ throwOnClaimRace: true }), while direct lookupAntigravityCaller default returns null.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const args = { app: 'claude', target_id: 'c1', message: 'hi' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-step1-owner',
      toolCallId: 'tc-step1-race',
      toolName: 'send',
      argsHash,
      event: 'PreToolUse',
      now,
    });

    const realRename = fs.renameSync;
    const mockRename = t.mock.method(fs, 'renameSync', function (src, dst) {
      if (typeof src === 'string' && path.basename(src).startsWith('ptu-')) {
        throw Object.assign(new Error('already claimed'), { code: 'ENOENT' });
      }
      return realRename.call(this, src, dst);
    });
    try {
      assert.equal(
        lookupAntigravityCaller({
          stateDir: fixture.stateDir,
          toolCallId: 'tc-step1-race',
          toolName: 'send',
          argsHash,
          now: now + 1,
          allowSessionFallback: true,
        }),
        null,
        'default direct lookupAntigravityCaller preserves null return on Step 1 claim race',
      );
      assert.throws(
        () => lookupAntigravityCaller({
          stateDir: fixture.stateDir,
          toolCallId: 'tc-step1-race',
          toolName: 'send',
          argsHash,
          now: now + 1,
          allowSessionFallback: true,
          throwOnClaimRace: true,
        }),
        err => err?.reason === 'caller_unverified' && err?.unidentified !== true,
        'lookupAntigravityCaller({ throwOnClaimRace: true }) throws caller_unverified without unidentified',
      );
      for (const env of [
        { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-step1-owner' },
        { ANTIGRAVITY_CONVERSATION_ID: 'ag-step1-owner' },
      ]) {
        await assert.rejects(
          resolveAntigravityCaller({
            stateDir: fixture.stateDir,
            env,
            toolName: 'send',
            args,
            metadata: { 'antigravity.google/tool_call_id': 'tc-step1-race' },
            now: now + 2,
          }),
          err => err?.reason === 'caller_unverified' && err?.unidentified !== true,
          `Step 1 claim race via resolveAntigravityCaller must never fall back to ANTIGRAVITY_CONVERSATION_ID (${JSON.stringify(env)})`,
        );
      }
    } finally {
      mockRename.mock.restore();
    }
  }
});

test('R9 C2 P1-5 & P2-1 & P2-2: caller retry floors & state_busy preservation, hook autostart stale-guard/clock-skew/sharing-retry, and bounded stream settle', async t => {
  // 1. C2 P1-5a: readEventFile guarantees >= 2 retries on CALLER_FILE_CHANGED even after a CPU stall exceeding until,
  //    throws state_busy when denied-*.json exhausts CALLER_FILE_CHANGED (or any file exhausts Windows sharing errors),
  //    and respects signal abort!
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const argsHash = hashAntigravityArgs({ app: 'claude' });
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r9-retry-ok',
      toolName: 'list_conversations',
      argsHash,
      event: 'PreToolUse',
      now,
    });
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const ptuFile = path.join(callersDir, fs.readdirSync(callersDir).find(n => n.startsWith('ptu-')));

    // Simulate a >1000ms CPU stall on attempt 1 + transient CALLER_FILE_CHANGED on attempts 1 & 2, succeeding on attempt 3!
    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const origFstat = fs.fstatSync;
    const origPerfNow = performance.now.bind(performance);
    let clockOffset = 0;
    let ptuOpenAttempts = 0;
    const trackedFds = new Set();
    t.mock.method(performance, 'now', () => origPerfNow() + clockOffset);
    t.mock.method(fs, 'openSync', (target, ...rest) => {
      const fd = origOpen(target, ...rest);
      if (path.resolve(String(target)) === path.resolve(ptuFile)) {
        ptuOpenAttempts++;
        trackedFds.add(fd);
        if (ptuOpenAttempts === 1) clockOffset += 2_000; // Exceed 500ms budget immediately on attempt 1!
      }
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => { trackedFds.delete(fd); return origClose(fd); });
    t.mock.method(fs, 'fstatSync', (fd, opts) => {
      const stat = origFstat(fd, opts);
      if (trackedFds.has(fd) && ptuOpenAttempts <= 2) {
        return {
          ...stat,
          isFile: () => true,
          isSymbolicLink: () => false,
          size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
        };
      }
      return stat;
    });
    try {
      const matched = lookupAntigravityCaller({
        stateDir: fixture.stateDir,
        toolName: 'list_conversations',
        argsHash,
        now: now + 1,
        consume: false,
      });
      assert.equal(matched?.conversationId, 'ag-r9-retry-ok');
      assert.equal(ptuOpenAttempts, 3, 'readEventFile must guarantee at least 2 retries even after attempt 1 stalls past until');
    } finally {
      t.mock.restoreAll();
    }

    // Exhausted CALLER_FILE_CHANGED on denied-*.json throws state_busy (never silently returns null!).
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-r9-denied-busy',
      toolName: 'list_conversations',
      argsHash,
      now: now + 2,
    });
    const deniedFile = path.join(callersDir, fs.readdirSync(callersDir).find(n => n.startsWith('denied-')));
    let deniedAttempts = 0;
    const deniedFds = new Set();
    let deniedOffset = 0;
    t.mock.method(performance, 'now', () => origPerfNow() + deniedOffset);
    t.mock.method(fs, 'openSync', (target, ...rest) => {
      const fd = origOpen(target, ...rest);
      if (path.resolve(String(target)) === path.resolve(deniedFile)) {
        deniedAttempts++;
        deniedFds.add(fd);
        deniedOffset += 2_000;
      }
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => { deniedFds.delete(fd); return origClose(fd); });
    t.mock.method(fs, 'fstatSync', (fd, opts) => {
      const stat = origFstat(fd, opts);
      if (deniedFds.has(fd)) {
        return {
          ...stat,
          isFile: () => true,
          isSymbolicLink: () => false,
          size: typeof stat.size === 'bigint' ? stat.size + 1n : stat.size + 1,
        };
      }
      return stat;
    });
    try {
      assert.throws(
        () => lookupAntigravityCaller({
          stateDir: fixture.stateDir,
          toolCallId: 'tc-r9-denied-busy',
          toolName: 'list_conversations',
          argsHash,
          now: now + 3,
        }),
        err => err?.reason === 'state_busy' && err?.code === 'CALLER_FILE_CHANGED',
        'exhausted CALLER_FILE_CHANGED on denied-*.json must throw state_busy',
      );
      assert.equal(deniedAttempts, 3, 'denied-*.json read must still perform 1 initial + 2 guaranteed retries');
    } finally {
      t.mock.restoreAll();
    }

    // Windows sharing error on claimPtuFile guarantees >= 2 retries after stall and respects abort signal.
    if (process.platform === 'win32') {
      const claimFixture = await nativeFixture(t);
      recordAntigravityCaller({
        stateDir: claimFixture.stateDir,
        conversationId: 'ag-r9-claim-retry',
        toolName: 'list_conversations',
        argsHash,
        event: 'PreToolUse',
        now,
      });
      const origRename = fs.renameSync;
      let renameAttempts = 0;
      let claimOffset = 0;
      t.mock.method(performance, 'now', () => origPerfNow() + claimOffset);
      t.mock.method(fs, 'renameSync', (src, dst) => {
        if (path.basename(String(src)).startsWith('ptu-')) {
          renameAttempts++;
          if (renameAttempts === 1) claimOffset += 2_000;
          if (renameAttempts <= 2) throw Object.assign(new Error('sharing'), { code: 'EBUSY' });
        }
        return origRename(src, dst);
      });
      try {
        const claimed = lookupAntigravityCaller({
          stateDir: claimFixture.stateDir,
          toolName: 'list_conversations',
          argsHash,
          now: now + 1,
        });
        assert.equal(claimed?.conversationId, 'ag-r9-claim-retry');
        assert.equal(renameAttempts, 3, 'claimPtuFile must guarantee at least 2 sharing retries even after CPU stall');
      } finally {
        t.mock.restoreAll();
      }

      // Aborting signal during claimPtuFile stops retries immediately with AbortError.
      const abortFixture = await nativeFixture(t);
      recordAntigravityCaller({
        stateDir: abortFixture.stateDir,
        conversationId: 'ag-r9-claim-abort',
        toolName: 'list_conversations',
        argsHash,
        event: 'PreToolUse',
        now,
      });
      const ac = new AbortController();
      t.mock.method(fs, 'renameSync', (src, dst) => {
        if (path.basename(String(src)).startsWith('ptu-')) {
          ac.abort(new DOMException('cancelled', 'AbortError'));
          throw Object.assign(new Error('sharing'), { code: 'EBUSY' });
        }
        return origRename(src, dst);
      });
      try {
        assert.throws(
          () => lookupAntigravityCaller({
            stateDir: abortFixture.stateDir,
            toolName: 'list_conversations',
            argsHash,
            now: now + 1,
            signal: ac.signal,
          }),
          err => err?.name === 'AbortError',
          'claimPtuFile retries must be gated by throwIfStopped(signal)',
        );
      } finally {
        t.mock.restoreAll();
      }

      // Exhausted Windows sharing error in readEventFile wraps as state_busy.
      const busyReadFixture = await nativeFixture(t);
      recordAntigravityCaller({
        stateDir: busyReadFixture.stateDir,
        conversationId: 'ag-r9-read-busy',
        event: 'SessionStart',
        now,
      });
      let busyOffset = 0;
      let busyReadAttempts = 0;
      t.mock.method(performance, 'now', () => origPerfNow() + busyOffset);
      t.mock.method(fs, 'openSync', (target, ...rest) => {
        if (path.basename(String(target)).startsWith('ses-')) {
          busyReadAttempts++;
          busyOffset += 2_000;
          throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        }
        return origOpen(target, ...rest);
      });
      try {
        assert.throws(
          () => lookupAntigravityCaller({ stateDir: busyReadFixture.stateDir, now: now + 1 }),
          err => err?.reason === 'state_busy' && err?.code === 'EBUSY',
          'exhausted Windows sharing error in readEventFile must throw state_busy',
        );
        assert.equal(busyReadAttempts, 3);
      } finally {
        t.mock.restoreAll();
      }
    }
  }

  // 2. C2 P1-5b: resolveAntigravityCaller({ verify: true }) preserves error.reason === 'state_busy'
  //    instead of downgrading transient state_busy into permanent caller_invalid!
  {
    const fixture = await nativeFixture(t);
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity.google/conversation_id': 'ag-r9-busy-verify' },
        env: {},
        verify: true,
        antigravity: {
          get: async () => { throw failure('Antigravity host registry is temporarily busy; retry.', 'state_busy', { code: 'HOST_CHANGED' }); },
        },
      }),
      err => err?.reason === 'state_busy' && err?.code === 'HOST_CHANGED',
      'resolveAntigravityCaller(verify:true) must preserve state_busy without downgrading to caller_invalid',
    );
  }

  // 3. C2 P2-1: removeExpiredAutoStartMarker cleans stale & future-skewed guards, isAutoStartMarkerExpired expires
  //    future clock skew (>60s), and Windows sharing errors on unlink/wx retry within 250ms.
  {
    const fixture = await nativeFixture(t);
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
    const lsAddress = '127.0.0.1:45581';
    const csrfToken = 'csrf-r9-p2-1';
    const lsKey = computeLsKey(lsAddress, csrfToken);
    const markerPath = path.join(callersDir, `autostart-${lsKey}.lock`);
    const guardPath = path.join(callersDir, `.tmp-autostart-${lsKey}.lock`);
    const env = {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    };
    const now = Date.now();

    // 3a. Stale guard (>5s old) on expired marker is unlinked once and autostart succeeds!
    fs.writeFileSync(markerPath, `${now - 45_000}\n`);
    fs.writeFileSync(guardPath, '');
    const staleSec = (now - 10_000) / 1000;
    fs.utimesSync(guardPath, staleSec, staleSec);
    let spawned = 0;
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r9-guard' }, env, [], {
      now,
      spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
    });
    assert.equal(spawned, 1, 'stale .tmp guard (>5s old) must be unlinked so expired autostart marker can be reclaimed');
    assert.equal(fs.existsSync(guardPath), false, 'guard must be cleaned up after takeover');

    // 3b. Fresh guard (<5s old) blocks takeover (no duplicate spawn)!
    fs.writeFileSync(markerPath, `${now - 45_000}\n`);
    fs.writeFileSync(guardPath, '');
    const freshSec = (now - 1_000) / 1000;
    fs.utimesSync(guardPath, freshSec, freshSec);
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r9-guard' }, env, [], {
      now,
      spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
    });
    assert.equal(spawned, 1, 'fresh .tmp guard (<5s old) must not be unlinked');
    fs.unlinkSync(guardPath);

    // 3c. Future-skewed marker payload (>60s in the future) AND future-skewed guard (>60s in the future) are treated as expired!
    fs.writeFileSync(markerPath, `${now + 120_000}\n`);
    fs.writeFileSync(guardPath, '');
    const futureSec = (now + 120_000) / 1000;
    fs.utimesSync(guardPath, futureSec, futureSec);
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r9-guard' }, env, [], {
      now,
      spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
    });
    assert.equal(spawned, 2, 'future-skewed (>60s) marker and guard must be treated as expired');

    // 3d. Future-skewed mtime (>60s in the future, even with normal payload) is treated as expired!
    fs.writeFileSync(markerPath, `${now - 1_000}\n`);
    fs.utimesSync(markerPath, futureSec, futureSec);
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r9-guard' }, env, [], {
      now,
      spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
    });
    assert.equal(spawned, 3, 'future-skewed (>60s) marker mtime must be treated as expired');

    // 3e. Windows sharing retry on unlinkSync(file) and writeFileSync(markerPath, wx)!
    if (process.platform === 'win32') {
      fs.writeFileSync(markerPath, `${now - 45_000}\n`);
      const origUnlink = fs.unlinkSync;
      const origWrite = fs.writeFileSync;
      let unlinkBusy = 0;
      let wxBusy = 0;
      t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(markerPath) && unlinkBusy < 2) {
          unlinkBusy++;
          throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        }
        return origUnlink(target, ...rest);
      });
      t.mock.method(fs, 'writeFileSync', (target, data, opts, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(markerPath) && opts?.flag === 'wx' && unlinkBusy >= 2 && wxBusy < 2) {
          wxBusy++;
          throw Object.assign(new Error('locked'), { code: 'EPERM' });
        }
        return origWrite(target, data, opts, ...rest);
      });
      try {
        await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r9-guard' }, env, [], {
          now,
          spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
        });
        assert.equal(unlinkBusy, 2);
        assert.equal(wxBusy, 2);
        assert.equal(spawned, 4, 'autostart unlink and wx create must retry Windows sharing errors');
      } finally {
        t.mock.restoreAll();
      }
    }
  }

  // 4. C2 P2-2: readBoundedStream settles immediately on already-destroyed/readableEnded streams,
  //    settles when stream emits 'close' without 'end', and ignores late 'data' after done!
  {
    const fixture = await nativeFixture(t);
    const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };

    // 4a. Already-destroyed stream -> settles without hanging!
    const destroyedStdin = new PassThrough();
    destroyedStdin.destroy();
    const outDestroyed = new PassThrough();
    await runAntigravityCallerHook({ stdin: destroyedStdin, stdout: outDestroyed, env: hookEnv, argv: [] });
    assert.equal(outDestroyed.read()?.toString('utf8'), '{}\n');

    // 4b. Already-readableEnded stream -> settles without hanging!
    const endedStdin = new PassThrough();
    endedStdin.end();
    endedStdin.resume();
    await new Promise(resolve => endedStdin.once('end', resolve));
    assert.equal(endedStdin.readableEnded, true);
    const outEnded = new PassThrough();
    await runAntigravityCallerHook({ stdin: endedStdin, stdout: outEnded, env: hookEnv, argv: [] });
    assert.equal(outEnded.read()?.toString('utf8'), '{}\n');

    // 4c. Stream emits 'close' without 'end' (plus late 'data' after close) -> settles cleanly without hanging!
    const closeOnlyStdin = Object.assign(new EventEmitter(), { destroyed: false, readableEnded: false });
    const outCloseOnly = new PassThrough();
    const closePromise = runAntigravityCallerHook({ stdin: closeOnlyStdin, stdout: outCloseOnly, env: hookEnv, argv: [] });
    await delay(10);
    closeOnlyStdin.emit('data', Buffer.from(JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'ag-close-only' })));
    closeOnlyStdin.emit('close');
    closeOnlyStdin.emit('data', Buffer.from('late data after close'));
    await closePromise;
    assert.equal(outCloseOnly.read()?.toString('utf8'), '{}\n');
    assert.equal(lookupAntigravityCaller({ stateDir: fixture.stateDir })?.conversationId, 'ag-close-only');
  }
});

test('R10 C1 P2-3 / P2-4 & C2 P1-2 / P2-1 / P2-2 / P2-3: dangling host symlink relevance, case/profileHome env rules, future-mtime pruning, ptu-only ses isolation, min-2 sharing retries, and tokenized autostart guard takeover', async t => {
  // 1. C1 P2-3: isRelevant probes antigravity-host.json via lstatSync (non-ENOENT treated as present, including dangling symlinks).
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
    const origLstat = fs.lstatSync;
    let lstatHit = 0;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(hostFile)) {
        lstatHit++;
        return {
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => true,
          size: 0n,
        };
      }
      return origLstat(target, opts);
    });
    try {
      const relevant = await antigravityProvider.isRelevant({ stateDir: fixture.stateDir, env: {} });
      assert.equal(relevant, true, 'dangling symlink at antigravity-host.json must remain relevant so bridge_doctor diagnoses it');
      assert.ok(lstatHit >= 1);
    } finally {
      t.mock.restoreAll();
    }

    // Non-ENOENT lstat error (e.g. EACCES) is also treated as present -> relevant: true.
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(hostFile)) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return origLstat(target, opts);
    });
    try {
      const relevant = await antigravityProvider.isRelevant({ stateDir: fixture.stateDir, env: {} });
      assert.equal(relevant, true, 'non-ENOENT lstatSync error on antigravity-host.json must remain relevant');
    } finally {
      t.mock.restoreAll();
    }
  }

  // 2. C1 P2-4: isRelevant & listPanelCatalog case-insensitive last-key env + platform-ordered profileHome with isLocalAbsolutePath.
  {
    const fixture = await nativeFixture(t);
    assert.equal(
      await antigravityProvider.isRelevant({
        stateDir: fixture.stateDir,
        platform: 'win32',
        env: { antigravity_ls_address: '127.0.0.1:12345' },
      }),
      true,
    );
    assert.equal(
      await antigravityProvider.isRelevant({
        stateDir: fixture.stateDir,
        platform: 'win32',
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:12345', antigravity_ls_address: '' },
      }),
      false,
      'cleared last-key antigravity_ls_address on win32 must not mark relevant',
    );

    // profileHome priority: win32 prefers USERPROFILE || HOME; POSIX prefers HOME || USERPROFILE; relative/UNC rejected.
    const stagedHome = path.join(fixture.root, 'r10-staged-home');
    const emptyHome = path.join(fixture.root, 'r10-empty-home');
    fs.mkdirSync(path.join(stagedHome, '.gemini', 'config', 'plugins', 'multi-agent-bridge'), { recursive: true });
    fs.writeFileSync(path.join(stagedHome, '.gemini', 'config', 'plugins', 'multi-agent-bridge', 'plugin.json'), '{}');
    fs.mkdirSync(emptyHome, { recursive: true });

    if (process.platform === 'win32') {
      assert.equal(
        await antigravityProvider.isRelevant({
          stateDir: fixture.stateDir,
          platform: 'win32',
          env: { USERPROFILE: `  ${stagedHome}  `, HOME: emptyHome },
        }),
        true,
        'win32 must trim USERPROFILE and prefer it over HOME',
      );
      assert.equal(
        await antigravityProvider.isRelevant({
          stateDir: fixture.stateDir,
          platform: 'win32',
          env: { USERPROFILE: emptyHome, HOME: stagedHome },
        }),
        false,
        'win32 must prefer non-empty USERPROFILE over HOME',
      );
    } else {
      assert.equal(
        await antigravityProvider.isRelevant({
          stateDir: fixture.stateDir,
          platform: 'darwin',
          env: { HOME: `  ${stagedHome}  `, USERPROFILE: emptyHome },
        }),
        true,
        'POSIX must trim HOME and prefer it over USERPROFILE',
      );
      assert.equal(
        await antigravityProvider.isRelevant({
          stateDir: fixture.stateDir,
          platform: 'darwin',
          env: { HOME: emptyHome, USERPROFILE: stagedHome },
        }),
        false,
        'POSIX must prefer non-empty HOME over USERPROFILE',
      );
    }
    // Relative or UNC profileHome must never be probed as a local plugin dir.
    assert.equal(
      await antigravityProvider.isRelevant({
        stateDir: fixture.stateDir,
        platform: 'win32',
        env: { USERPROFILE: '\\\\evil\\share\\home' },
      }),
      false,
    );
    assert.equal(
      await antigravityProvider.isRelevant({
        stateDir: fixture.stateDir,
        platform: 'darwin',
        env: { HOME: 'relative/home' },
      }),
      false,
    );

    // listPanelCatalog honors case-insensitive last-key direct env on win32.
    const csrfToken = `csrf-r10-panel-${crypto.randomUUID()}`;
    const ls = await mockLsServer(t, {
      csrfToken,
      conversations: new Map([
        ['ag-panel-case', { conversationId: 'ag-panel-case', annotations: { title: 'Panel Case' }, state: { runState: 'RUN_STATE_IDLE' } }],
      ]),
    });
    const catalog = await antigravityProvider.listPanelCatalog({
      config: {
        stateDir: fixture.stateDir,
        platform: 'win32',
        env: {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
          antigravity_ls_address: ls.lsAddress,
          antigravity_csrf_token: csrfToken,
        },
      },
      exchange: null,
      signal: undefined,
    });
    assert.deepEqual(catalog.sessions.map(s => s.session_id), ['ag-panel-case']);
  }

  // 3. C2 P1-2: pruneCallersDir prunes future-mtime (> CALLER_TTL_MS ahead) temp & corrupt denied/ptu/ses files after backward NTP jump!
  {
    const fixture = await nativeFixture(t);
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const farFutureSec = (now + CALLER_TTL_MS + 15_000) / 1000;
    const slightFutureSec = (now + 1_000) / 1000;

    const farFiles = [
      path.join(callersDir, '.tmp-far-future'),
      path.join(callersDir, 'denied-1700000000000-abcdef123456.json'),
      path.join(callersDir, 'ptu-1700000000000-abcdef123456.json'),
      path.join(callersDir, 'ses-abcdef1234567890.json'),
    ];
    for (const file of farFiles) {
      fs.writeFileSync(file, '{corrupt');
      fs.utimesSync(file, farFutureSec, farFutureSec);
    }
    const slightTemp = path.join(callersDir, '.tmp-slight-future');
    fs.writeFileSync(slightTemp, 'in-flight');
    fs.utimesSync(slightTemp, slightFutureSec, slightFutureSec);

    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r10-prune-trigger',
      event: 'SessionStart',
      now,
    });
    for (const file of farFiles) {
      assert.equal(fs.existsSync(file), false, `far-future corrupt/temp file must be pruned: ${path.basename(file)}`);
    }
    assert.equal(fs.existsSync(slightTemp), true, 'slightly-future temp file within CALLER_TTL_MS must be preserved');
  }

  // 4. C2 P2-1: mode='ptu' skips ses-*.json so corrupt ses-*.json does not break ptu-only lookups/verification/reconciliation/denials!
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
    const corruptSes = path.join(callersDir, 'ses-0123456789abcdef.json');
    fs.writeFileSync(corruptSes, '{broken-ses-json');

    const args = { app: 'claude', target_id: 'c1', message: 'hi' };
    const argsHash = hashAntigravityArgs(args);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r10-ptu-only',
      event: 'PreToolUse',
      toolName: 'send',
      toolCallId: 'tc-r10-ptu-1',
      argsHash,
      now,
    });

    // allowSessionFallback: false skips corrupt ses-*.json and matches ptu cleanly!
    const directLookup = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-r10-ptu-1',
      toolName: 'send',
      argsHash,
      now,
      allowSessionFallback: false,
      consume: false,
    });
    assert.equal(directLookup?.conversationId, 'ag-r10-ptu-only');

    // resolveAntigravityCaller with meta + toolCallId (verifyMetaExactToolCall) succeeds despite corrupt ses-*.json!
    const metaResolved = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'com.google.antigravity/conversationId': 'ag-r10-ptu-only', toolCallId: 'tc-r10-ptu-1' },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args,
      now,
    });
    assert.equal(metaResolved.conversationId, 'ag-r10-ptu-only');

    // resolveAntigravityCaller with hook store (exact toolCallId + toolArgs + reconcileMetaHookEntry + consumeMatchingDeniedCall) ignores corrupt ses-*.json!
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r10-ptu-only',
      event: 'PreToolUse',
      toolName: 'send',
      argsHash,
      now,
    });
    const hookResolved = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args,
      now,
    });
    assert.equal(hookResolved.conversationId, 'ag-r10-ptu-only');

    // Subagent denial collision check (consumeMatchingDeniedCall) also skips corrupt ses-*.json!
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash,
      now,
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {},
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'send',
        args,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );

    // Meanwhile allowSessionFallback: true STILL reads ses-*.json and fails closed on corrupt ses-*.json!
    assert.throws(
      () => lookupAntigravityCaller({ stateDir: fixture.stateDir, now, allowSessionFallback: true }),
      err => err?.reason === 'state_unavailable',
    );
  }

  // 5. C2 P2-2: writeEventFileAtomic min-2 sharing retry floor + no extra unlink after rename + never masks error on cleanup failure.
  if (process.platform === 'win32') {
    const fixture = await nativeFixture(t);
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    let renameBusy = 0;
    let perfCalls = 0;
    let tmpUnlinksOnSuccess = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(String(from)).startsWith('.tmp-') && renameBusy < 2) {
        renameBusy++;
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    });
    t.mock.method(fs, 'unlinkSync', target => {
      if (path.basename(String(target)).startsWith('.tmp-')) tmpUnlinksOnSuccess++;
      return origUnlink(target);
    });
    t.mock.method(performance, 'now', () => {
      perfCalls++;
      return perfCalls === 1 ? 1000 : 1000 + 5000;
    });
    try {
      recordAntigravityCaller({
        stateDir: fixture.stateDir,
        conversationId: 'ag-r10-atomic-retry',
        event: 'SessionStart',
      });
      assert.equal(renameBusy, 2, 'writeEventFileAtomic must enforce min-2 sharing retry floor');
      assert.equal(tmpUnlinksOnSuccess, 0, 'successful rename must not unlink tmpPath in finally');
    } finally {
      t.mock.restoreAll();
    }

    // Permanent rename error must NOT be masked even if tmp cleanup fails!
    const origRename2 = fs.renameSync;
    const origUnlink2 = fs.unlinkSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(String(from)).startsWith('.tmp-')) {
        throw Object.assign(new Error('original-rename-fail'), { code: 'EIO' });
      }
      return origRename2(from, to);
    });
    t.mock.method(fs, 'unlinkSync', target => {
      if (path.basename(String(target)).startsWith('.tmp-')) {
        throw Object.assign(new Error('cleanup-unlink-fail'), { code: 'EPERM' });
      }
      return origUnlink2(target);
    });
    try {
      assert.throws(
        () => recordAntigravityCaller({
          stateDir: fixture.stateDir,
          conversationId: 'ag-r10-atomic-fail',
          event: 'SessionStart',
        }),
        err => err?.code === 'EIO' && err?.message === 'original-rename-fail',
        'failed tmpPath cleanup in finally must never mask the original write/rename error',
      );
    } finally {
      t.mock.restoreAll();
    }
  }

  // 6. C2 P2-3: removeExpiredAutoStartMarker writes unique guard token, verifies token before unlinking in finally,
  //    and on stale takeover atomically renames guard -> reclaimed and verifies reclaimed mtimeMs is actually stale!
  {
    const fixture = await nativeFixture(t);
    const lsAddress = '127.0.0.1:49994';
    const csrfToken = 'csrf-r10-guard';
    const lsKey = computeLsKey(lsAddress, csrfToken);
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
    const markerPath = path.join(callersDir, `autostart-${lsKey}.lock`);
    const guardPath = path.join(callersDir, `.tmp-autostart-${lsKey}.lock`);
    const env = {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    };
    const now = Date.now();

    // 6a. Guard token verification in finally: if another process replaced guard with a new token while we ran,
    //     our finally block must NOT unlink the other process's guard!
    fs.writeFileSync(markerPath, `${now - 45_000}\n`);
    const origUnlink = fs.unlinkSync;
    let observedGuardToken = '';
    let replacedGuard = false;
    t.mock.method(fs, 'unlinkSync', target => {
      if (path.resolve(String(target)) === path.resolve(markerPath) && !replacedGuard) {
        replacedGuard = true;
        observedGuardToken = fs.readFileSync(guardPath, 'utf8').trim();
        fs.writeFileSync(guardPath, 'other-pid-deadbeef1234');
      }
      return origUnlink(target);
    });
    let spawned = 0;
    try {
      await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r10-guard-token' }, env, [], {
        now,
        spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
      });
    } finally {
      t.mock.restoreAll();
    }
    assert.match(observedGuardToken, /^\d+-[0-9a-f]{12}$/, 'guard must contain unique pid-hex token');
    assert.equal(fs.existsSync(guardPath), true, 'finally must NOT unlink guard when its token no longer matches ours');
    assert.equal(fs.readFileSync(guardPath, 'utf8').trim(), 'other-pid-deadbeef1234');
    fs.unlinkSync(guardPath);

    // 6b. Stale takeover race: guard looked stale on initial lstat, but before renameSync a concurrent process replaced it
    //     with a fresh guard -> post-rename lstatSync(reclaimed) detects it is NOT stale, restores/fails closed cleanly, 0 extra spawns!
    fs.writeFileSync(markerPath, `${now - 45_000}\n`);
    const staleSec = (now - 10_000) / 1000;
    const freshSec = (now - 500) / 1000;

    const origWriteRace = fs.writeFileSync;
    const origRename = fs.renameSync;
    let plantedStaleGuard = false;
    let racedFresh = false;
    t.mock.method(fs, 'writeFileSync', (target, data, opts, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(markerPath) && opts?.flag === 'wx' && !plantedStaleGuard) {
        plantedStaleGuard = true;
        origWriteRace(guardPath, 'old-stale-token');
        fs.utimesSync(guardPath, staleSec, staleSec);
      }
      return origWriteRace(target, data, opts, ...rest);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.resolve(String(from)) === path.resolve(guardPath) && !racedFresh) {
        racedFresh = true;
        origWriteRace(guardPath, 'concurrent-fresh-owner');
        fs.utimesSync(guardPath, freshSec, freshSec);
      }
      return origRename(from, to);
    });
    const spawnsBeforeRace = spawned;
    try {
      await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r10-guard-race' }, env, [], {
        now,
        spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
      });
    } finally {
      t.mock.restoreAll();
    }
    assert.equal(plantedStaleGuard, true);
    assert.equal(racedFresh, true);
    assert.equal(spawned, spawnsBeforeRace, 'stale takeover that raced with a fresh guard must fail closed with 0 duplicate spawns');
    assert.equal(fs.existsSync(guardPath), true, 'fresh guard moved during race must be safely restored');
    assert.equal(fs.readFileSync(guardPath, 'utf8').trim(), 'concurrent-fresh-owner');
    const strayReclaimed = fs.readdirSync(callersDir).filter(n => n.startsWith('.tmp-reclaimed-'));
    assert.deepEqual(strayReclaimed, [], 'reclaimed temp path must be cleaned up');
    fs.unlinkSync(guardPath);

    // 6c. Min-2 sharing retry floor on hooks/antigravity-caller.mjs unlinkWithSharingRetry & writeExclusiveWithSharingRetry
    //     even when an AV/GC stall advances performance.now() past the 250ms budget!
    if (process.platform === 'win32') {
      fs.writeFileSync(markerPath, `${now - 45_000}\n`);
      const origUnlinkFloor = fs.unlinkSync;
      const origWriteFloor = fs.writeFileSync;
      let unlinkBusyFloor = 0;
      let wxBusyFloor = 0;
      let fakeClock = 1_000;
      t.mock.method(performance, 'now', () => fakeClock);
      t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(markerPath) && unlinkBusyFloor < 2) {
          unlinkBusyFloor++;
          fakeClock += 5_000;
          throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        }
        return origUnlinkFloor(target, ...rest);
      });
      t.mock.method(fs, 'writeFileSync', (target, data, opts, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(markerPath) && opts?.flag === 'wx' && unlinkBusyFloor >= 2 && wxBusyFloor < 2) {
          wxBusyFloor++;
          fakeClock += 5_000;
          throw Object.assign(new Error('locked'), { code: 'EPERM' });
        }
        return origWriteFloor(target, data, opts, ...rest);
      });
      const spawnsBeforeFloor = spawned;
      try {
        await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r10-hook-floor' }, env, [], {
          now,
          spawnImpl: () => { spawned++; return { on() {}, unref() {} }; },
        });
        assert.equal(unlinkBusyFloor, 2, 'hook unlinkWithSharingRetry must enforce min-2 retry floor');
        assert.equal(wxBusyFloor, 2, 'hook writeExclusiveWithSharingRetry must enforce min-2 retry floor');
        assert.equal(spawned, spawnsBeforeFloor + 1);
      } finally {
        t.mock.restoreAll();
      }
    }
  }
});

test('R11 C2 P1-1 / P2-1 & C1 P2-1: corrupt-host autostart recovery, onBeforeClaim ptu preservation, and caller readEnvLast + platform forwarding', async t => {
  // 1. C2 P1-1 / C1 P2-3: maybeAutoStartHost treats HOST_JSON_CORRUPT as empty registry (spawning once under 30s cooldown)
  //    while rethrowing state_busy, future schemaVersion, oversized, and symlink errors (0 spawns, hook still fails open).
  {
    const lsAddress = '127.0.0.1:49997';
    const csrfToken = 'csrf-r11-autostart-corrupt';
    const now = Date.now();

    // 1a. Corrupt JSON -> spawns sidecar once, then 30s cooldown suppresses immediate re-spawn!
    const fixCorrupt = await nativeFixture(t);
    fs.mkdirSync(fixCorrupt.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fixCorrupt.stateDir, 'antigravity-host.json'), '{truncated-corrupt-json');
    const envCorrupt = {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixCorrupt.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    };
    let corruptSpawns = 0;
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-corrupt-1' }, envCorrupt, [], {
      now,
      spawnImpl: () => { corruptSpawns++; return { on() {}, unref() {} }; },
    });
    assert.equal(corruptSpawns, 1, 'HOST_JSON_CORRUPT must trigger self-healing sidecar spawn');
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-corrupt-1' }, envCorrupt, [], {
      now: now + 5_000,
      spawnImpl: () => { corruptSpawns++; return { on() {}, unref() {} }; },
    });
    assert.equal(corruptSpawns, 1, '30s autostart cooldown must prevent duplicate spawns while corrupt host heals');

    // 1b. Future schemaVersion -> rethrown, 0 spawns, hook still fails open!
    const fixSchema = await nativeFixture(t);
    fs.mkdirSync(fixSchema.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fixSchema.stateDir, 'antigravity-host.json'), JSON.stringify({
      schemaVersion: 2,
      pid: process.pid,
      port: 65111,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt: now,
    }));
    let nonCorruptSpawns = 0;
    const outSchema = await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-schema' }, {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixSchema.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    }, [], {
      now,
      spawnImpl: () => { nonCorruptSpawns++; return { on() {}, unref() {} }; },
    });
    assert.equal(outSchema, '{}\n');
    assert.equal(nonCorruptSpawns, 0, 'future schemaVersion must not trigger autostart spawn');

    // 1c. Oversized antigravity-host.json -> rethrown, 0 spawns!
    const fixOversized = await nativeFixture(t);
    fs.mkdirSync(fixOversized.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fixOversized.stateDir, 'antigravity-host.json'), ' '.repeat(20_000));
    await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-oversized' }, {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixOversized.stateDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    }, [], {
      now,
      spawnImpl: () => { nonCorruptSpawns++; return { on() {}, unref() {} }; },
    });
    assert.equal(nonCorruptSpawns, 0, 'oversized antigravity-host.json must not trigger autostart spawn');

    // 1d. Symlink at antigravity-host.json -> rethrown, 0 spawns!
    const fixSymlink = await nativeFixture(t);
    fs.mkdirSync(fixSymlink.stateDir, { recursive: true, mode: 0o700 });
    const symlinkHostFile = path.join(fixSymlink.stateDir, 'antigravity-host.json');
    fs.writeFileSync(symlinkHostFile, '{}');
    const origLstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(symlinkHostFile)) {
        return {
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => true,
          size: 0n,
        };
      }
      return origLstat(target, opts);
    });
    try {
      await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-symlink' }, {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixSymlink.stateDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      }, [], {
        now,
        spawnImpl: () => { nonCorruptSpawns++; return { on() {}, unref() {} }; },
      });
      assert.equal(nonCorruptSpawns, 0, 'symlink host registry must not trigger autostart spawn');
    } finally {
      t.mock.restoreAll();
    }

    // 1e. state_busy (exhausted read retries) -> rethrown, 0 spawns!
    const fixBusy = await nativeFixture(t);
    fs.mkdirSync(fixBusy.stateDir, { recursive: true, mode: 0o700 });
    const busyHostFile = path.join(fixBusy.stateDir, 'antigravity-host.json');
    fs.writeFileSync(busyHostFile, JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      port: 65112,
      generation: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      publishedAt: now,
    }));
    const origLstatBusy = fs.lstatSync;
    let fakeNowBusy = 1_000;
    t.mock.method(performance, 'now', () => {
      fakeNowBusy += 5_000;
      return fakeNowBusy;
    });
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      const stat = origLstatBusy(target, opts);
      if (path.resolve(String(target)) === path.resolve(busyHostFile) && opts?.bigint) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeNs: stat.mtimeNs + BigInt(fakeNowBusy) });
      }
      return stat;
    });
    try {
      await runHookRaw({ hookEventName: 'SessionStart', conversationId: 'ag-r11-busy' }, {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixBusy.stateDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      }, [], {
        now,
        spawnImpl: () => { nonCorruptSpawns++; return { on() {}, unref() {} }; },
      });
      assert.equal(nonCorruptSpawns, 0, 'state_busy must not trigger autostart spawn');
    } finally {
      t.mock.restoreAll();
    }
  }

  // 2. C2 P2-1: onBeforeClaim rejects conflicting ANTIGRAVITY_CONVERSATION_ID BEFORE consuming another conversation's ptu-*.json!
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const args = { app: 'claude', target_id: 'c-r11', message: 'hello' };
    const argsHash = hashAntigravityArgs(args);

    // 2a. Exact toolCallId match path (matchExactToolCallId).
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r11-owner',
      event: 'PreToolUse',
      toolName: 'send',
      toolCallId: 'tc-r11-preserve',
      argsHash,
      now,
    });
    const listPtuFiles = () => fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-'));
    assert.equal(listPtuFiles().length, 1);

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { toolCallId: 'tc-r11-preserve' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-other' },
        toolName: 'send',
        args,
        now,
      }),
      err => err?.reason === 'caller_unverified',
    );
    assert.equal(listPtuFiles().length, 1, 'conflicting ANTIGRAVITY_CONVERSATION_ID must NOT consume exact toolCallId ptu-*.json');

    const ownerExact = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { toolCallId: 'tc-r11-preserve' },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-owner' },
      toolName: 'send',
      args,
      now,
    });
    assert.equal(ownerExact.conversationId, 'ag-r11-owner');
    assert.equal(ownerExact.source, 'hook');
    assert.equal(listPtuFiles().length, 0, 'legitimate owner call consumes its ptu-*.json');

    // 2b. Step 2 toolArgs match path (lookupAntigravityCaller).
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r11-owner',
      event: 'PreToolUse',
      toolName: 'send',
      argsHash,
      now,
    });
    assert.equal(listPtuFiles().length, 1);

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {},
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-other' },
        toolName: 'send',
        args,
        now,
      }),
      err => err?.reason === 'caller_unverified',
    );
    assert.equal(listPtuFiles().length, 1, 'conflicting ANTIGRAVITY_CONVERSATION_ID must NOT consume Step 2 toolArgs ptu-*.json');

    const ownerArgs = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-owner' },
      toolName: 'send',
      args,
      now,
    });
    assert.equal(ownerArgs.conversationId, 'ag-r11-owner');
    assert.equal(ownerArgs.source, 'hook');
    assert.equal(listPtuFiles().length, 0);

    // 2c. Step 3 non-consuming session match still rejects conflicting ANTIGRAVITY_CONVERSATION_ID.
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r11-owner',
      event: 'SessionStart',
      now,
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {},
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-other' },
        toolName: 'list_conversations',
        args: {},
        now,
      }),
      err => err?.reason === 'caller_unverified',
    );
  }

  // 3. C1 P2-1 (caller.mjs side): readEnvLast(env, name, platform) + forwarding platform to getAntigravityConversation.
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-r11-caller-win';
    const ls = await mockLsServer(t, {
      csrfToken,
      conversations: new Map([
        ['ag-r11-win-main', { conversationId: 'ag-r11-win-main', annotations: { title: 'Win Main' }, state: { runState: 'RUN_STATE_IDLE' } }],
        ['ag-r11-win-sub', { conversationId: 'ag-r11-win-sub', metadata: { parentConversationId: 'ag-r11-win-main' }, state: { runState: 'RUN_STATE_IDLE' } }],
      ]),
    });

    const winEnv = {
      MULTI_AGENT_BRIDGE_CLIENT: 'claude',
      multi_agent_bridge_client: 'antigravity',
      ANTIGRAVITY_CONVERSATION_ID: 'ag-r11-stale-first',
      antigravity_conversation_id: 'ag-r11-win-main',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      antigravity_ls_address: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'wrong-first',
      antigravity_csrf_token: csrfToken,
    };
    const resolvedWin = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: winEnv,
      toolName: 'list_conversations',
      verify: true,
      platform: 'win32',
    });
    assert.equal(resolvedWin.conversationId, 'ag-r11-win-main');
    assert.equal(resolvedWin.source, 'env');

    // Live subagent check succeeds via forwarded platform: 'win32' -> lowercase direct LS env!
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {},
        env: { ...winEnv, antigravity_conversation_id: 'ag-r11-win-sub' },
        toolName: 'list_conversations',
        verify: false,
        platform: 'win32',
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );

    // On platform: 'linux', lowercase antigravity_conversation_id is ignored!
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {},
        env: { antigravity_conversation_id: 'ag-r11-win-main' },
        toolName: 'list_conversations',
        platform: 'linux',
      }),
      err => err?.reason === 'caller_invalid',
    );
  }
});

test('R12 C2 P1-1 / P2-1 / P2-2: metadata-rejected subagent denial cleanup and platform forwarding in client.mjs & hooks/antigravity-caller.mjs', async t => {
  // 1. C2 P1-1: Metadata-rejected subagents clean up hook denied-*.json so main calls are never poisoned for 30s!
  {
    const fixture = await nativeFixture(t);
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const listDenied = () => (fs.existsSync(callersDir)
      ? fs.readdirSync(callersDir).filter(n => n.startsWith('denied-')).sort()
      : []);
    const listPtu = () => (fs.existsSync(callersDir)
      ? fs.readdirSync(callersDir).filter(n => n.startsWith('ptu-')).sort()
      : []);
    const now = Date.now();
    const args = { app: 'claude', limit: 10 };
    const argsHash = hashAntigravityArgs(args);

    // 1a. Exact toolCallId match when assertNotAntigravitySubagent rejects parent_conversation_id:
    //     strips toolName/argsHash (unblocking main calls) while preserving toolCallId replay protection!
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-r12-sub-exact',
      toolName: 'list_conversations',
      argsHash,
      now,
    });
    assert.equal(listDenied().length, 1);

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {
          'antigravity.google/parent_conversation_id': 'ag-r12-main',
          toolCallId: 'tc-r12-sub-exact',
        },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'list_conversations',
        args,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    const afterExactFiles = listDenied();
    assert.equal(afterExactFiles.length, 1);
    const strippedExact = JSON.parse(fs.readFileSync(path.join(callersDir, afterExactFiles[0]), 'utf8'));
    assert.equal(strippedExact.toolCallId, 'tc-r12-sub-exact', 'exact toolCallId must stay preserved for replay denial');
    assert.equal(strippedExact.toolName, undefined, 'toolName must be stripped so main calls are not blocked');
    assert.equal(strippedExact.argsHash, undefined, 'argsHash must be stripped so main calls are not blocked');

    // Main call with identical (toolName, args) and NO toolCallId now succeeds cleanly!
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r12-main',
      event: 'PreToolUse',
      toolName: 'list_conversations',
      argsHash,
      now: now + 10,
    });
    const mainAfterExact = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'list_conversations',
      args,
      now: now + 20,
    });
    assert.equal(mainAfterExact.conversationId, 'ag-r12-main');
    assert.equal(mainAfterExact.source, 'hook');

    // Replay of the denied toolCallId WITHOUT parent_conversation_id is STILL refused!
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { toolCallId: 'tc-r12-sub-exact' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'ag-r12-main' },
        toolName: 'list_conversations',
        args,
        now: now + 30,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    for (const file of listDenied()) fs.unlinkSync(path.join(callersDir, file));

    // 1b. No toolCallId in _meta, two toolCallId-less denied-*.json files exist -> claims ONLY 1 oldest matching entry!
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolName: 'list_conversations',
      argsHash,
      now: now - 200,
    });
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolName: 'list_conversations',
      argsHash,
      now: now - 100,
    });
    const twoDeniedBefore = listDenied();
    assert.equal(twoDeniedBefore.length, 2);

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { parent_conversation_id: 'ag-r12-main' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'list_conversations',
        args,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    const remainingAfterOne = listDenied();
    assert.equal(remainingAfterOne.length, 1, 'must claim exactly 1 oldest matching denied-*.json');
    assert.equal(remainingAfterOne[0], twoDeniedBefore[1], 'newer denied-*.json must stay intact for second subagent');

    // Second subagent rejection claims the remaining denied-*.json; then main call succeeds!
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { parent_conversation_id: 'ag-r12-main' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'list_conversations',
        args,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    assert.deepEqual(listDenied(), []);

    // 1c. No toolCallId in _meta, but hook recorded denied-*.json WITH toolCallId -> strips toolName/argsHash and preserves toolCallId!
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolCallId: 'tc-r12-hook-only',
      toolName: 'list_conversations',
      argsHash,
      now,
    });
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { parent_conversation_id: 'ag-r12-main' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'list_conversations',
        args,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    const hookOnlyFiles = listDenied();
    assert.equal(hookOnlyFiles.length, 1);
    const strippedHookOnly = JSON.parse(fs.readFileSync(path.join(callersDir, hookOnlyFiles[0]), 'utf8'));
    assert.equal(strippedHookOnly.toolCallId, 'tc-r12-hook-only');
    assert.equal(strippedHookOnly.toolName, undefined);
    assert.equal(strippedHookOnly.argsHash, undefined);
    for (const file of listDenied()) fs.unlinkSync(path.join(callersDir, file));

    // 1d. antigravityConversationId rejection (root_conversation_id !== conversation_id) ALSO cleans up denied-*.json
    //     without touching a concurrent main conversation's ptu-*.json!
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'ag-r12-main',
      event: 'PreToolUse',
      toolName: 'send',
      argsHash: hashAntigravityArgs({ app: 'claude', target_id: 'c1', message: 'hi' }),
      now,
    });
    const sendArgs = { app: 'claude', target_id: 'c1', message: 'hi' };
    recordDeniedAntigravityCall({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash: hashAntigravityArgs(sendArgs),
      now,
    });
    assert.equal(listDenied().length, 1);
    assert.equal(listPtu().length, 1);

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: {
          conversation_id: 'ag-r12-sub-child',
          root_conversation_id: 'ag-r12-main',
        },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
        toolName: 'send',
        args: sendArgs,
        now,
      }),
      err => err?.reason === 'access_denied' && err?.subagent === true,
    );
    assert.deepEqual(listDenied(), [], 'antigravityConversationId subagent rejection must clean up matching denied-*.json');
    assert.equal(listPtu().length, 1, 'concurrent main ptu-*.json must remain untouched');

    const mainSend = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: {},
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
      toolName: 'send',
      args: sendArgs,
      now: now + 10,
    });
    assert.equal(mainSend.conversationId, 'ag-r12-main');
    assert.equal(mainSend.source, 'hook');
  }

  // 2. C2 P2-1: sendAntigravityMessageDirect forwards platform to hasUnsafeNodeDebug,
  //    both validateAntigravityMessageArgs calls, resolveAntigravityExecutable, and path.win32/path.posix basename!
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-r12-send-plat';
    let rpcMode = 'ok';
    const sendServer = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        if (rpcMode === 'ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unimplemented' }));
      });
    });
    await new Promise(resolve => sendServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => sendServer.close(resolve)));
    const lsAddress = `127.0.0.1:${sendServer.address().port}`;

    // 2a. hasUnsafeNodeDebug(env, { platform }): lowercase node_debug blocked on win32, ignored on linux.
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-nd',
        text: 'hello',
        env: { node_debug: 'http' },
        platform: 'win32',
      }),
      err => err?.reason === 'access_denied' && err?.deliveryUnknown === false,
      'platform:win32 must detect lowercase node_debug',
    );
    const okLinuxNd = await sendAntigravityMessageDirect({
      lsAddress,
      csrfToken,
      conversationId: 'conv-r12-nd',
      text: 'hello',
      env: { node_debug: 'http' },
      platform: 'linux',
    });
    assert.equal(okLinuxNd.status, 'submitted');

    // 2b. First validateAntigravityMessageArgs: >16,000 UTF-16 units rejected on win32, accepted on linux!
    const longText = 'a'.repeat(16_001);
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-len1',
        text: longText,
        env: {},
        platform: 'win32',
      }),
      err => err?.reason === 'queued_message_too_long',
      'platform:win32 must enforce 16,000-unit arg limit',
    );
    const okLinuxLong = await sendAntigravityMessageDirect({
      lsAddress,
      csrfToken,
      conversationId: 'conv-r12-len1',
      text: longText,
      env: {},
      platform: 'linux',
    });
    assert.equal(okLinuxLong.status, 'submitted');

    // 2c. Second validateAntigravityMessageArgs (CLI fallback command-line quoting limit):
    //     15,600 quotes (quoted ~31,202 + ~703 default overhead = 31,905 <= 32,000) PASSES the first check,
    //     then a long binary path pushes the SECOND check over 32,000 on win32 (while passing on linux)!
    rpcMode = 'fallback';
    const quotedText = '"'.repeat(15_600);
    const longWinCommand = `C:\\${'d'.repeat(1_000)}\\agentapi.exe`;
    let cliSpawnedCount = 0;
    const fakeExecFile = (_cmd, _args, _opts, cb) => {
      cliSpawnedCount++;
      process.nextTick(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-r12-len2' } } }), ''));
      return { stdin: { on() {}, end() {} } };
    };
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-len2',
        text: quotedText,
        binary: { command: longWinCommand, prefixArgs: [] },
        env: {},
        platform: 'win32',
        execFileImpl: fakeExecFile,
      }),
      err => err?.reason === 'queued_message_too_long',
      'platform:win32 must enforce the second Windows CLI command-line length check before spawning',
    );
    assert.equal(cliSpawnedCount, 0);

    const okLinuxQuoted = await sendAntigravityMessageDirect({
      lsAddress,
      csrfToken,
      conversationId: 'conv-r12-len2',
      text: quotedText,
      binary: { command: `/${'d'.repeat(1_000)}/agentapi`, prefixArgs: [] },
      env: {},
      platform: 'linux',
      execFileImpl: fakeExecFile,
    });
    assert.equal(okLinuxQuoted.status, 'submitted');
    assert.equal(cliSpawnedCount, 1);

    // 2d. resolveAntigravityExecutable({ env, platform }): lowercase multi_agent_bridge_antigravity_bin resolved on win32, ignored on linux.
    if (process.platform === 'win32') {
      const fakeExe = path.join(fixture.root, 'r12-client-agentapi.exe');
      fs.writeFileSync(fakeExe, '');
      const envLower = {
        multi_agent_bridge_antigravity_bin: fakeExe,
        PATH: '',
        LOCALAPPDATA: '',
        USERPROFILE: '',
        HOME: '',
      };
      let resolvedCmd = null;
      const winResolved = await sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-bin',
        text: 'hello bin',
        env: envLower,
        platform: 'win32',
        execFileImpl: (cmd, _args, _opts, cb) => {
          resolvedCmd = cmd;
          process.nextTick(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-r12-bin' } } }), ''));
          return { stdin: { on() {}, end() {} } };
        },
      });
      assert.equal(winResolved.status, 'submitted');
      assert.equal(resolvedCmd, fakeExe);

      await assert.rejects(
        sendAntigravityMessageDirect({
          lsAddress,
          csrfToken,
          conversationId: 'conv-r12-bin',
          text: 'hello bin',
          env: envLower,
          platform: 'linux',
          execFileImpl: fakeExecFile,
        }),
        err => err?.reason === 'route_unavailable',
        'platform:linux must ignore lowercase win32 bin env in resolveAntigravityExecutable',
      );
    }

    // 2e. path.win32 vs path.posix basename for cli_kind diagnostics!
    const diagDir = path.join(fixture.root, 'r12-clikind-diag');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    await runWithDiagContext({
      stateDir: diagDir,
      env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
      comp: 'service',
      op: 'send',
      app: 'antigravity',
    }, async () => {
      await sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-kind-win',
        text: 'hello kind',
        binary: { command: 'C:\\tools\\agentapi.exe', prefixArgs: [] },
        env: {},
        platform: 'win32',
        execFileImpl: (_cmd, _args, _opts, cb) => {
          process.nextTick(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-r12-kind-win' } } }), ''));
          return { stdin: { on() {}, end() {} } };
        },
      });
      await sendAntigravityMessageDirect({
        lsAddress,
        csrfToken,
        conversationId: 'conv-r12-kind-posix',
        text: 'hello kind',
        binary: { command: '/opt/dir\\agentapi', prefixArgs: [] },
        env: {},
        platform: 'linux',
        execFileImpl: (_cmd, _args, _opts, cb) => {
          process.nextTick(() => cb(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-r12-kind-posix' } } }), ''));
          return { stdin: { on() {}, end() {} } };
        },
      });
    });
    const cliEvents = readDiagnosticEvents({ stateDir: diagDir, limit: 50 }).filter(e => e.phase === 'cli_exec');
    assert.equal(cliEvents.length, 2);
    assert.equal(cliEvents[0].cli_kind, 'agentapi', 'path.win32.basename must classify C:\\tools\\agentapi.exe as agentapi');
    assert.equal(cliEvents[1].cli_kind, 'agy', 'path.posix.basename must not split backslash on linux (/opt/dir\\agentapi -> agy)');
  }

  // 3. C2 P2-2: hooks/antigravity-caller.mjs forwards platform to hasUnsafeNodeDebug,
  //    maybeAutoStartHost, buildAutoStartEnv, readEnvLast, and isLocalAbsolutePath!
  {
    const now = Date.now();

    // 3a. hasUnsafeNodeDebug(env, { platform }): lowercase node_debug blocks recording on win32, allowed on linux.
    const fixNdWin = await nativeFixture(t);
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r12-nd-win' },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixNdWin.stateDir, node_debug: 'http' },
      [],
      { now, platform: 'win32' },
    );
    assert.equal(hasFreshAntigravityCaller({ stateDir: fixNdWin.stateDir, now }), false, 'platform:win32 must treat lowercase node_debug as unsafe');

    const fixNdLinux = await nativeFixture(t);
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r12-nd-linux' },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixNdLinux.stateDir, node_debug: 'http' },
      [],
      { now, platform: 'linux' },
    );
    assert.equal(hasFreshAntigravityCaller({ stateDir: fixNdLinux.stateDir, now }), true, 'platform:linux must ignore lowercase node_debug');

    // Error-handler catch path also forwards platform to hasUnsafeNodeDebug:
    // on platform:'linux' with lowercase node_debug, malformed JSON reaches the catch block AND passes
    // the catch-path !hasUnsafeNodeDebug(env, { platform }) guard to lstat diagStateDir; on win32 it never runs!
    fs.mkdirSync(fixNdWin.stateDir, { recursive: true, mode: 0o700 });
    let winCatchLstats = 0;
    let linuxCatchLstats = 0;
    const origLstatNd = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(fixNdWin.stateDir)) winCatchLstats++;
      if (resolved === path.resolve(fixNdLinux.stateDir)) linuxCatchLstats++;
      return origLstatNd.call(fs, target, ...rest);
    });
    try {
      await runHookRaw(
        '{malformed-json',
        { MULTI_AGENT_BRIDGE_STATE_DIR: fixNdWin.stateDir, node_debug: 'http' },
        [],
        { now, platform: 'win32' },
      );
      await runHookRaw(
        '{malformed-json',
        { MULTI_AGENT_BRIDGE_STATE_DIR: fixNdLinux.stateDir, node_debug: 'http' },
        [],
        { now, platform: 'linux' },
      );
    } finally {
      t.mock.restoreAll();
    }
    assert.equal(winCatchLstats, 0, 'win32 guard must short-circuit before touching stateDir when lowercase node_debug is set');
    assert.ok(linuxCatchLstats >= 1, 'linux error-path guard must ignore lowercase node_debug and proceed to lstat diagStateDir');

    // 3b. maybeAutoStartHost + buildAutoStartEnv + readEnvLast + isLocalAbsolutePath under platform: 'win32':
    //     reads lowercase LS/path/log vars, preserves local drive path, drops POSIX path!
    const fixAutoWin = await nativeFixture(t);
    let winSpawnedEnv = null;
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r12-auto-win' },
      {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixAutoWin.stateDir,
        antigravity_ls_address: '127.0.0.1:49801',
        antigravity_csrf_token: 'csrf-r12-auto-win',
        antigravity_app_data_dir: 'C:\\Users\\demo\\.gemini\\antigravity',
        antigravity_agentapi_exe: '/usr/local/bin/agentapi',
        multi_agent_bridge_log: 'debug',
      },
      [],
      {
        now,
        platform: 'win32',
        spawnImpl: (_cmd, _args, opts) => {
          winSpawnedEnv = opts.env;
          return { on() {}, unref() {} };
        },
      },
    );
    assert.ok(winSpawnedEnv, 'platform:win32 must spawn host from lowercase antigravity_ls_address/antigravity_csrf_token');
    assert.equal(winSpawnedEnv.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:49801');
    assert.equal(winSpawnedEnv.ANTIGRAVITY_CSRF_TOKEN, 'csrf-r12-auto-win');
    assert.equal(winSpawnedEnv.ANTIGRAVITY_APP_DATA_DIR, 'C:\\Users\\demo\\.gemini\\antigravity');
    assert.equal(winSpawnedEnv.ANTIGRAVITY_AGENTAPI_EXE, undefined, 'POSIX path must fail isLocalAbsolutePath(..., win32)');
    assert.equal(winSpawnedEnv.MULTI_AGENT_BRIDGE_LOG, 'debug');

    // 3c. maybeAutoStartHost + buildAutoStartEnv + readEnvLast + isLocalAbsolutePath under platform: 'linux':
    //     reads POSIX path, rejects Windows drive path, ignores lowercase multi_agent_bridge_log and lowercase LS vars!
    const fixAutoLinux = await nativeFixture(t);
    let linuxSpawnedEnv = null;
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r12-auto-linux' },
      {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixAutoLinux.stateDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49802',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-r12-auto-linux',
        ANTIGRAVITY_APP_DATA_DIR: '/home/demo/.gemini/antigravity',
        ANTIGRAVITY_AGENTAPI_EXE: 'C:\\tools\\agentapi.exe',
        multi_agent_bridge_log: 'debug',
      },
      [],
      {
        now,
        platform: 'linux',
        spawnImpl: (_cmd, _args, opts) => {
          linuxSpawnedEnv = opts.env;
          return { on() {}, unref() {} };
        },
      },
    );
    assert.ok(linuxSpawnedEnv, 'platform:linux must spawn host for uppercase LS env vars');
    assert.equal(linuxSpawnedEnv.ANTIGRAVITY_APP_DATA_DIR, '/home/demo/.gemini/antigravity');
    assert.equal(linuxSpawnedEnv.ANTIGRAVITY_AGENTAPI_EXE, undefined, 'Windows drive path must fail isLocalAbsolutePath(..., linux)');
    assert.equal(linuxSpawnedEnv.MULTI_AGENT_BRIDGE_LOG, undefined, 'lowercase multi_agent_bridge_log must be ignored on linux');

    const fixAutoLinuxLower = await nativeFixture(t);
    let lowerLinuxSpawns = 0;
    await runHookRaw(
      { hookEventName: 'SessionStart', conversationId: 'ag-r12-auto-linux-lower' },
      {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixAutoLinuxLower.stateDir,
        antigravity_ls_address: '127.0.0.1:49803',
        antigravity_csrf_token: 'csrf-r12-auto-linux-lower',
      },
      [],
      {
        now,
        platform: 'linux',
        spawnImpl: () => {
          lowerLinuxSpawns++;
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(lowerLinuxSpawns, 0, 'platform:linux must ignore lowercase antigravity_ls_address/antigravity_csrf_token');
  }
});

test('R13 C2 P1-1 / P2-1 / P2-2: client signalBinds & expired-deadline classification, CPU-stall soft-stop guards, and platform-ordered profile home fallback', async t => {
  const fixture = await nativeFixture(t);

  function busySpinMs(ms) {
    const until = performance.now() + ms;
    while (performance.now() < until) { /* intentional synchronous CPU stall */ }
  }

  // 1. C2 P1-1: connectRpc, sendViaConnectRpc, and executeCli respect signalBinds and expired-deadline checks.
  {
    const sockets = new Set();
    const hungServer = http.createServer((req, _res) => {
      req.resume();
    });
    hungServer.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise(resolve => hungServer.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => hungServer.close(resolve));
    });
    const hungAddr = `127.0.0.1:${hungServer.address().port}`;

    const fallbackServer = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unimplemented' }));
      });
    });
    await new Promise(resolve => fallbackServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => fallbackServer.close(resolve)));
    const fallbackAddr = `127.0.0.1:${fallbackServer.address().port}`;

    // 1a. connectRpc with signalBinds (rem <= timeoutMs) rejects with CallDeadlineError, NOT route_unverified.
    for (const timeoutMs of [10_000, 180]) {
      const callRpcBind = startCall({ deadlineMs: 180 });
      try {
        await assert.rejects(
          getAntigravityConversationDirect({
            lsAddress: hungAddr,
            csrfToken: 'csrf-r13-rpc',
            conversationId: 'conv-r13-bind',
            signal: callRpcBind.signal,
            timeoutMs,
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
          `connectRpc signalBinds (timeoutMs=${timeoutMs}) must emit BRIDGE_DEADLINE`,
        );
      } finally {
        callRpcBind.dispose();
      }
    }

    // 1b. connectRpc with !signalBinds under CPU stall (local timer expires before outer abort fires,
    //     while remainingMs(signal) <= 0) STILL emits CallDeadlineError!
    {
      const callRpcStall = startCall({ deadlineMs: 160 });
      const spinTimer = setTimeout(() => busySpinMs(140), 50);
      spinTimer.unref?.();
      try {
        await assert.rejects(
          getAntigravityConversationDirect({
            lsAddress: hungAddr,
            csrfToken: 'csrf-r13-rpc-stall',
            conversationId: 'conv-r13-stall',
            signal: callRpcStall.signal,
            timeoutMs: 90,
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
          'connectRpc local timer firing after outer deadline passed must emit BRIDGE_DEADLINE',
        );
      } finally {
        clearTimeout(spinTimer);
        callRpcStall.dispose();
      }
    }

    // 1c-1f. Run sendViaConnectRpc & executeCli deadline cases concurrently (~5.3s wall time total).
    const cliBinary = { command: process.execPath, prefixArgs: [] };
    await Promise.all([
      // 1c. sendViaConnectRpc with signalBinds (rem ~5_200 <= 45_000) emits delivery_unconfirmed + BRIDGE_DEADLINE.
      (async () => {
        const callSendBind = startCall({ deadlineMs: 5_200 });
        try {
          await assert.rejects(
            sendAntigravityMessageDirect({
              lsAddress: hungAddr,
              csrfToken: 'csrf-r13-send',
              conversationId: 'conv-r13-send-bind',
              text: 'hello bind',
              binary: cliBinary,
              signal: callSendBind.signal,
            }),
            err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true && err?.code === 'BRIDGE_DEADLINE',
            'sendViaConnectRpc signalBinds must emit delivery_unconfirmed with code BRIDGE_DEADLINE',
          );
        } finally {
          callSendBind.dispose();
        }
      })(),

      // 1d. executeCli with signalBinds (rem ~5_200 <= cliTimeoutMs 10_000) emits delivery_unconfirmed + BRIDGE_DEADLINE.
      (async () => {
        const callCliBind = startCall({ deadlineMs: 5_200 });
        let killed = false;
        try {
          await assert.rejects(
            sendAntigravityMessageDirect({
              lsAddress: fallbackAddr,
              csrfToken: 'csrf-r13-cli',
              conversationId: 'conv-r13-cli-bind',
              text: 'hello cli bind',
              binary: cliBinary,
              cliTimeoutMs: 10_000,
              signal: callCliBind.signal,
              execFileImpl: () => ({
                kill() { killed = true; },
                stdin: { on() {}, end() {} },
              }),
            }),
            err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true && err?.code === 'BRIDGE_DEADLINE',
            'executeCli signalBinds must emit delivery_unconfirmed with code BRIDGE_DEADLINE',
          );
          assert.equal(killed, true);
        } finally {
          callCliBind.dispose();
        }
      })(),

      // 1e. executeCli with !signalBinds under CPU stall (cliTimer expires when remainingMs(signal) <= 0
      //     before signal abort fires) emits delivery_unconfirmed + BRIDGE_DEADLINE!
      (async () => {
        const callCliStall = startCall({ deadlineMs: 5_220 });
        const spinTimer = setTimeout(() => busySpinMs(180), 5_080);
        spinTimer.unref?.();
        try {
          await assert.rejects(
            sendAntigravityMessageDirect({
              lsAddress: fallbackAddr,
              csrfToken: 'csrf-r13-cli-stall',
              conversationId: 'conv-r13-cli-stall',
              text: 'hello cli stall',
              binary: cliBinary,
              cliTimeoutMs: 5_140,
              signal: callCliStall.signal,
              execFileImpl: () => ({
                kill() {},
                stdin: { on() {}, end() {} },
              }),
            }),
            err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true && err?.code === 'BRIDGE_DEADLINE',
            'executeCli cliTimer firing after outer deadline passed must emit code BRIDGE_DEADLINE',
          );
        } finally {
          clearTimeout(spinTimer);
          callCliStall.dispose();
        }
      })(),

      // 1f. executeCli execFile callback fires with killed:true while remainingMs(signal) <= 0
      //     and before signal.aborted flips -> deadline classification emits BRIDGE_DEADLINE (not ABORT_ERR)!
      (async () => {
        const callCliCb = startCall({ deadlineMs: 5_200 });
        let cbTimer;
        try {
          await assert.rejects(
            sendAntigravityMessageDirect({
              lsAddress: fallbackAddr,
              csrfToken: 'csrf-r13-cli-cb',
              conversationId: 'conv-r13-cli-cb',
              text: 'hello cli cb',
              binary: cliBinary,
              cliTimeoutMs: 10_000,
              signal: callCliCb.signal,
              execFileImpl: (_cmd, _args, _opts, cb) => {
                cbTimer = setTimeout(() => {
                  busySpinMs(160);
                  assert.equal(callCliCb.signal.aborted, false, 'precondition: abort timer has not fired yet');
                  cb(Object.assign(new Error('killed'), { killed: true }), '', '');
                }, 5_080);
                cbTimer.unref?.();
                return { kill() {}, stdin: { on() {}, end() {} } };
              },
            }),
            err => err?.reason === 'delivery_unconfirmed' && err?.deliveryUnknown === true && err?.code === 'BRIDGE_DEADLINE',
            'executeCli callback with remainingMs(signal) <= 0 must classify as BRIDGE_DEADLINE, not ABORT_ERR',
          );
        } finally {
          clearTimeout(cbTimer);
          callCliCb.dispose();
        }
      })(),
    ]);
  }

  // 2. C2 P2-1: runDiscoveryWithDeadline and awaitIdleUntilSoftStop throw CallDeadlineError
  //    (never return stale snapshot / soft-stop) when outer deadline expires under 100% CPU stall!
  {
    const stallAppData = path.join(fixture.root, 'r13-stall-appdata');
    const stallConvDir = path.join(stallAppData, 'conversations');
    fs.mkdirSync(stallConvDir, { recursive: true });
    const convUuid = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(path.join(stallConvDir, `${convUuid}.db`), '');

    const lsStall = await mockLsServer(t, { csrfToken: 'csrf-r13-stall', conversations: new Map() });
    const staleSnap = [{ conversation_id: convUuid, title: 'Stale', status: 'idle', updated_at: '2026-12-28T00:00:00Z' }];

    // 2a. runDiscoveryWithDeadline CPU stall: soft-stop timer (~225ms) fires before outer timer (300ms)
    //     while remainingMs(signal) <= 0 -> must throw CallDeadlineError instead of returning staleSnap!
    {
      const listState = createAntigravityListState();
      listState.preferDiskIndexUntil = performance.now() + 60_000;
      listState.lastSnapshot = { conversations: staleSnap, capturedAt: performance.now(), partial: false };
      const callDisc = startCall({ deadlineMs: 300 });
      let spinTimer;
      try {
        await assert.rejects(
          listAntigravityConversationsDirect({
            lsAddress: lsStall.lsAddress,
            csrfToken: 'csrf-r13-stall',
            limit: 10,
            signal: callDisc.signal,
            env: { ANTIGRAVITY_LS_ADDRESS: lsStall.lsAddress, ANTIGRAVITY_APP_DATA_DIR: stallAppData },
            listState,
            waitForIdle: idleSignal => new Promise((_resolve, reject) => {
              spinTimer = setTimeout(() => busySpinMs(220), 120);
              spinTimer.unref?.();
              const onAbort = () => reject(Object.assign(new Error('idle aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
              if (idleSignal.aborted) return onAbort();
              idleSignal.addEventListener('abort', onAbort, { once: true });
            }),
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE',
          'runDiscoveryWithDeadline must throw CallDeadlineError when outer deadline expired under CPU stall',
        );
      } finally {
        clearTimeout(spinTimer);
        callDisc.dispose();
      }
    }

    // 2b. awaitIdleUntilSoftStop CPU stall: discovery passes first waitForIdle, then ownership probe stalls
    //     past both softStopAt (~225ms) and outer deadline (300ms) -> must throw CallDeadlineError, NOT staleSnap!
    {
      const listState = createAntigravityListState();
      listState.preferDiskIndexUntil = performance.now() + 60_000;
      listState.lastSnapshot = { conversations: staleSnap, capturedAt: performance.now(), partial: false };
      const callIdle = startCall({ deadlineMs: 300 });
      let idleCalls = 0;
      let spinTimer;
      try {
        await assert.rejects(
          listAntigravityConversationsDirect({
            lsAddress: lsStall.lsAddress,
            csrfToken: 'csrf-r13-stall',
            limit: 10,
            signal: callIdle.signal,
            env: { ANTIGRAVITY_LS_ADDRESS: lsStall.lsAddress, ANTIGRAVITY_APP_DATA_DIR: stallAppData },
            listState,
            waitForIdle: idleSignal => {
              idleCalls++;
              if (idleCalls === 1) return Promise.resolve();
              return new Promise((_resolve, reject) => {
                spinTimer = setTimeout(() => busySpinMs(220), 120);
                spinTimer.unref?.();
                const onAbort = () => reject(Object.assign(new Error('idle aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
                if (idleSignal.aborted) return onAbort();
                idleSignal.addEventListener('abort', onAbort, { once: true });
              });
            },
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE',
          'awaitIdleUntilSoftStop must throw CallDeadlineError when outer deadline expired under CPU stall',
        );
        assert.ok(idleCalls >= 2, 'must reach awaitIdleUntilSoftStop inside scanDiskBackedConversations');
      } finally {
        clearTimeout(spinTimer);
        callIdle.dispose();
      }
    }
  }

  // 3. C2 P2-2: Platform-ordered [USERPROFILE, HOME] on win32 and [HOME, USERPROFILE] on non-win32
  //    with isLocalAbsolutePath fallback in both candidateConversationDirs (client.mjs) and isRelevant (index.mjs)!
  {
    const emptyStateDir = path.join(fixture.root, 'r13-home-empty-state');
    fs.mkdirSync(emptyStateDir, { recursive: true, mode: 0o700 });

    // 3a. Real filesystem checks on host platform.
    const homeA = path.join(fixture.root, 'r13-home-a');
    const homeB = path.join(fixture.root, 'r13-home-b');
    const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    fs.mkdirSync(path.join(homeA, '.gemini', 'antigravity', 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(homeB, '.gemini', 'antigravity', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(homeA, '.gemini', 'antigravity', 'conversations', `${idA}.db`), '');
    fs.writeFileSync(path.join(homeB, '.gemini', 'antigravity', 'conversations', `${idB}.db`), '');
    const pluginBDir = path.join(homeB, '.gemini', 'config', 'plugins', 'multi-agent-bridge');
    fs.mkdirSync(pluginBDir, { recursive: true });
    fs.writeFileSync(path.join(pluginBDir, 'plugin.json'), '{}');

    const envBothValid = process.platform === 'win32'
      ? { USERPROFILE: homeA, HOME: homeB }
      : { HOME: homeA, USERPROFILE: homeB };
    const envFirstInvalid = process.platform === 'win32'
      ? { USERPROFILE: '/posix/not-local-on-win32', HOME: homeB }
      : { HOME: 'C:\\win32\\not-local-on-posix', USERPROFILE: homeB };

    assert.deepEqual(
      discoverDiskCandidateIds({ env: envBothValid }).candidates.map(c => c.id),
      [idA],
      'candidateConversationDirs must prefer platform primary home when both USERPROFILE and HOME are valid',
    );
    assert.deepEqual(
      discoverDiskCandidateIds({ env: envFirstInvalid }).candidates.map(c => c.id),
      [idB],
      'candidateConversationDirs must fall back to secondary home when primary fails isLocalAbsolutePath',
    );
    assert.equal(
      await antigravityProvider.isRelevant({ stateDir: emptyStateDir, env: envBothValid }),
      false,
      'isRelevant must check platform primary home first (no plugin.json in homeA)',
    );
    assert.equal(
      await antigravityProvider.isRelevant({ stateDir: emptyStateDir, env: envFirstInvalid }),
      true,
      'isRelevant must fall back to secondary home when primary fails isLocalAbsolutePath',
    );

    // 3b. Cross-platform explicit platform:'win32' and platform:'linux' preference & fallback assertions (runs on all OSes!).
    const probedPaths = [];
    const origLstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      const str = String(target);
      if (str.includes('r13-probe-')) {
        probedPaths.push(str);
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return origLstat.call(fs, target, ...rest);
    });
    try {
      // Non-win32 prefers HOME over USERPROFILE.
      probedPaths.length = 0;
      discoverDiskCandidateIds({
        env: { USERPROFILE: '/r13-probe-up', HOME: '/r13-probe-home' },
        platform: 'linux',
      });
      assert.ok(probedPaths.some(p => p.startsWith('/r13-probe-home/')), `linux must prefer HOME, probed ${JSON.stringify(probedPaths)}`);
      assert.equal(probedPaths.some(p => p.includes('r13-probe-up')), false);

      probedPaths.length = 0;
      await antigravityProvider.isRelevant({
        stateDir: emptyStateDir,
        env: { USERPROFILE: '/r13-probe-up', HOME: '/r13-probe-home' },
        platform: 'linux',
      });
      assert.deepEqual(probedPaths, ['/r13-probe-home/.gemini/config/plugins/multi-agent-bridge/plugin.json']);

      // Non-win32 falls back from Windows-style HOME to POSIX USERPROFILE.
      probedPaths.length = 0;
      discoverDiskCandidateIds({
        env: { HOME: 'C:\\r13-probe-win', USERPROFILE: '/r13-probe-up-fb' },
        platform: 'linux',
      });
      assert.ok(probedPaths.some(p => p.startsWith('/r13-probe-up-fb/')), `linux must fall back to USERPROFILE, probed ${JSON.stringify(probedPaths)}`);

      probedPaths.length = 0;
      await antigravityProvider.isRelevant({
        stateDir: emptyStateDir,
        env: { HOME: 'C:\\r13-probe-win', USERPROFILE: '/r13-probe-up-fb' },
        platform: 'linux',
      });
      assert.deepEqual(probedPaths, ['/r13-probe-up-fb/.gemini/config/plugins/multi-agent-bridge/plugin.json']);

      // win32 prefers USERPROFILE over HOME.
      probedPaths.length = 0;
      discoverDiskCandidateIds({
        env: { USERPROFILE: 'C:\\r13-probe-up', HOME: 'C:\\r13-probe-home' },
        platform: 'win32',
      });
      assert.ok(probedPaths.some(p => p.startsWith('C:\\r13-probe-up\\')), `win32 must prefer USERPROFILE, probed ${JSON.stringify(probedPaths)}`);
      assert.equal(probedPaths.some(p => p.includes('r13-probe-home')), false);

      probedPaths.length = 0;
      await antigravityProvider.isRelevant({
        stateDir: emptyStateDir,
        env: { USERPROFILE: 'C:\\r13-probe-up', HOME: 'C:\\r13-probe-home' },
        platform: 'win32',
      });
      assert.deepEqual(probedPaths, ['C:\\r13-probe-up\\.gemini\\config\\plugins\\multi-agent-bridge\\plugin.json']);

      // win32 falls back from POSIX USERPROFILE to Windows HOME.
      probedPaths.length = 0;
      discoverDiskCandidateIds({
        env: { USERPROFILE: '/r13-probe-posix', HOME: 'C:\\r13-probe-home-fb' },
        platform: 'win32',
      });
      assert.ok(probedPaths.some(p => p.startsWith('C:\\r13-probe-home-fb\\')), `win32 must fall back to HOME, probed ${JSON.stringify(probedPaths)}`);

      probedPaths.length = 0;
      await antigravityProvider.isRelevant({
        stateDir: emptyStateDir,
        env: { USERPROFILE: '/r13-probe-posix', HOME: 'C:\\r13-probe-home-fb' },
        platform: 'win32',
      });
      assert.deepEqual(probedPaths, ['C:\\r13-probe-home-fb\\.gemini\\config\\plugins\\multi-agent-bridge\\plugin.json']);
    } finally {
      t.mock.restoreAll();
    }
  }
});
