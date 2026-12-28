import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readProcessStart, stopProcessProbe } from '../../lib/providers/claude/process.mjs';
import { canonicalClaudeSocket } from '../../lib/providers/claude/sessions.mjs';
import { encodeFrame, messageTool, mockPipe } from '../native-helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const testRoot = path.join(repoRoot, 'work', 'real-world-scenarios');
const hostScript = path.join(repoRoot, 'scripts', 'antigravity-host.mjs');
const mcpScript = path.join(repoRoot, 'scripts', 'mcp.mjs');
const hookScript = path.join(repoRoot, 'hooks', 'antigravity-caller.mjs');
const fakeCliPath = path.join(repoRoot, 'test', 'fixtures', 'fake-antigravity-cli.mjs');

const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

/**
 * Isolated test harness that guarantees strict LIFO teardown:
 * all child processes (MCP servers & sidecars) stop FIRST, then mock servers/pipes close,
 * then process probe stops, and ONLY LAST is the temp directory removed (preventing Windows EBUSY).
 */
async function createScenarioHarness(t) {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, 'scenario-'));
  const stateDir = path.join(root, 'state');
  const cwd = path.join(root, 'workspace with spaces');
  await mkdir(cwd, { recursive: true });
  const cleanups = [];
  const registerCleanup = fn => { cleanups.push(fn); };
  const subT = { after: registerCleanup };

  t.after(async () => {
    const errors = [];
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try { await cleanups[i](); } catch (err) { errors.push(err); }
    }
    try { stopProcessProbe(); } catch (err) { errors.push(err); }
    try {
      assert.equal(path.dirname(path.resolve(root)), path.resolve(testRoot));
      assert.ok(path.basename(root).startsWith('scenario-'));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch (err) {
      errors.push(err);
    }
    if (errors.length) throw errors[0];
  });

  return { root, stateDir, cwd, subT, registerCleanup };
}

function cleanBaseEnv(fixtureRoot, overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('MULTI_AGENT_BRIDGE_') ||
      key.startsWith('CLAUDE_CODEX_BRIDGE_') ||
      key.startsWith('CODEX_CLAUDE_BRIDGE_') ||
      key.startsWith('ANTIGRAVITY_') ||
      key.startsWith('CLAUDE_CODE_MESSAGING_') ||
      key === 'CODEX_APP_TOOLS_PIPE_PATH' ||
      key === 'CODEX_THREAD_ID' ||
      key === 'CLAUDE_CONFIG_DIR' ||
      key === 'CODEX_HOME'
    ) {
      delete env[key];
    }
  }
  env.MULTI_AGENT_BRIDGE_DAEMON = 'off';
  env.CLAUDE_CONFIG_DIR = path.join(fixtureRoot, 'claude-config');
  env.CODEX_HOME = path.join(fixtureRoot, 'codex-home');
  return { ...env, ...overrides };
}

function createCrossPlatformFakeBinary(dir, scriptPath) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    fs.writeFileSync(
      path.join(dir, 'agentapi.js'),
      `const { pathToFileURL } = require('node:url');\nimport(pathToFileURL(${JSON.stringify(scriptPath)}).href).catch(() => { process.exit(1); });\n`,
    );
    const batPath = path.join(dir, 'agentapi.bat');
    fs.writeFileSync(batPath, `@echo off\r\n"${process.execPath}" agentapi %*\r\n`);
    return { binPath: batPath, cwd: dir };
  }
  const shQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
  const wrapperPath = path.join(dir, 'agentapi');
  fs.writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapperPath, 0o755);
  return { binPath: wrapperPath, cwd: dir };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function raceWithTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(onTimeout()); } catch (err) { reject(err); }
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(intervalMs);
  }
}

async function startMockLsServer(h, { csrfToken, conversations }) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, body });
      if (req.headers['connect-protocol-version'] !== '1' || req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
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
  h.registerCleanup(close);
  return { lsAddress: `127.0.0.1:${server.address().port}`, requests, close };
}

async function setupClaudeRegistry(h, { name = 'Real Mock Claude' } = {}) {
  const registryDir = path.join(h.root, 'claude-registry');
  fs.mkdirSync(registryDir, { recursive: true });
  const claudePipe = await mockPipe(h.subT);
  const sessionId = crypto.randomUUID();
  const realStart = await readProcessStart(process.pid);
  assert.ok(realStart?.start, 'readProcessStart must resolve current test runner PID');
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart: realStart.start,
    pidDomain,
    messagingSocketPath: claudePipe.pipePath,
    cwd: h.cwd,
    name,
    version: '2.1.335',
    status: 'idle',
  }));
  const keyHash = crypto.createHash('sha256').update(canonicalClaudeSocket(claudePipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: '5'.repeat(32),
    procStartFt: realStart.start,
    pidDomain,
  }));
  return { registryDir, sessionId, claudePipe };
}

async function setupCodexDesktopPipe(h, { threadId = `codex-${crypto.randomUUID().slice(0, 8)}`, title = 'Codex Desktop Thread' } = {}) {
  const receivedPrompts = [];
  const pipe = await mockPipe(h.subT, {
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
                threads: [{ id: threadId, kind: 'codex', hostId: 'local', title, status: 'idle', cwd: h.cwd }],
              }),
            }],
          },
        }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'send_message_to_thread') {
        receivedPrompts.push(message.params.arguments);
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: 'sent' }] },
        }));
      }
    },
  });
  return { pipe, threadId, receivedPrompts };
}

async function spawnSidecar(h, { lsAddress, csrfToken, fakeBin, cliLogFile }) {
  const hostFile = path.join(h.stateDir, 'antigravity-host.json');
  const env = cleanBaseEnv(h.root, {
    MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: fakeBin.binPath,
    FAKE_ANTIGRAVITY_LOG_FILE: cliLogFile,
    FAKE_ANTIGRAVITY_MODE: 'ok',
  });
  const child = spawn(process.execPath, [hostScript, '--exit-on-stdin-close'], {
    cwd: fakeBin.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.resume();
  const closed = new Promise(resolve => child.once('close', resolve));
  const stop = async ({ hard = false } = {}) => {
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    if (hard) {
      try { child.kill('SIGKILL'); } catch {}
      return await raceWithTimeout(closed, 10_000, () => {
        try { child.kill(); } catch {}
        return closed;
      });
    }
    try { child.stdin.end(); } catch {}
    return await raceWithTimeout(closed, 10_000, () => {
      try { child.kill('SIGKILL'); } catch {}
      return closed;
    });
  };
  h.registerCleanup(() => stop());

  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`Sidecar exited early (${child.exitCode})`);
    if (!fs.existsSync(hostFile)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
      const all = [parsed, ...(Array.isArray(parsed.hosts) ? parsed.hosts : [])];
      return all.some(entry => entry.pid === child.pid);
    } catch {
      return false;
    }
  }, { label: `sidecar pid=${child.pid} registration` });

  return { child, pid: child.pid, stop };
}

async function spawnMcpClient(h, {
  env,
  cwd = repoRoot,
  clientInfo = { name: 'integration-test', version: '1.0.0' },
  autoInit = true,
  parentProxy = false,
}) {
  const proxyCode = [
    'const { spawn } = require("node:child_process");',
    'const c = spawn(process.execPath, [process.argv[1]], { stdio: "inherit", windowsHide: true });',
    'for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { c.kill(); } catch {} });',
    'c.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));',
  ].join(' ');
  const args = parentProxy ? ['-e', proxyCode, mcpScript] : [mcpScript];
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let exited = false;
  let exitCode = null;
  const pending = new Map();
  const exitPromise = new Promise(resolve => {
    child.once('close', code => {
      exited = true;
      exitCode = code;
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(new Error(`MCP process exited early (code ${code})`));
      }
      pending.clear();
      resolve(code);
    });
  });

  child.stdout.setEncoding('utf8');
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (exited) return reject(new Error(`MCP process already exited (code ${exitCode})`));
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP request ${method} timed out`));
    }, 20_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const notify = (method, params = {}) => {
    if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = async () => {
    if (exited) return exitCode;
    try { child.stdin.end(); } catch {}
    return await raceWithTimeout(exitPromise, 10_000, () => {
      try { child.kill('SIGKILL'); } catch {}
      return exitPromise;
    });
  };
  h.registerCleanup(close);

  let initReply = null;
  if (autoInit) {
    initReply = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
    assert.ok(initReply.error === undefined, 'MCP initialization failed');
    notify('notifications/initialized', {});
  }

  return { pid: child.pid, request, notify, initReply, close };
}

function runHookSubprocess(payload, { env, cwd = repoRoot, args = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Hook subprocess timed out`));
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function fireCallMcpToolHook(h, {
  conversationId,
  serverName = 'multi-agent-bridge_multi-agent-bridge',
  toolName,
  argumentsObj,
  toolCallId = `call_${crypto.randomUUID().slice(0, 12)}`,
}) {
  const res = await runHookSubprocess({
    hookEventName: 'PreToolUse',
    conversationId,
    toolCall: {
      id: toolCallId,
      name: 'call_mcp_tool',
      args: {
        ServerName: serverName,
        ToolName: toolName,
        ...(argumentsObj !== undefined ? { Arguments: argumentsObj } : {}),
      },
    },
  }, { env: cleanBaseEnv(h.root, { MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir }), args: ['--event=PreToolUse'] });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '');
  return res;
}

/**
 * Mirrors hooks/receive.js's real long-poll loop:
 * starts claude_mod_inbox take, waits for <stateDir>/claude-mod-inbox/<pid>.json to register,
 * and re-polls if an 8-second poll window expires before the incoming message finishes verifying.
 */
async function startModReceiverTake(claudeMcp, { stateDir, sessionId, instance }) {
  const regFile = path.join(stateDir, 'claude-mod-inbox', `${process.pid}.json`);
  const callTake = () => claudeMcp.request('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'take', session_id: sessionId, instance },
    _meta: { 'claudecode/toolUseId': `toolu_plugin_${crypto.randomUUID()}` },
  });

  const firstPoll = callTake();
  await waitFor(() => fs.existsSync(regFile), { label: 'claude-mod-inbox registration' });

  const claimPromise = (async () => {
    let reply = await firstPoll;
    for (let attempt = 0; attempt < 4; attempt++) {
      assert.equal(reply.result?.isError, undefined, JSON.stringify(reply.result));
      const content = reply.result.structuredContent;
      if (content?.id && typeof content?.text === 'string') return content;
      reply = await callTake();
    }
    throw new Error(`claude_mod_inbox take did not receive a queued message: ${JSON.stringify(reply.result)}`);
  })();

  return { claimPromise };
}

async function settleModClaim(claudeMcp, { sessionId, instance, id, accepted = true }) {
  const res = await claudeMcp.request('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'settle', session_id: sessionId, instance, id, accepted },
    _meta: { 'claudecode/toolUseId': `toolu_plugin_${crypto.randomUUID()}` },
  });
  assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
}

async function discardModInbox(claudeMcp, { sessionId, instance }) {
  await claudeMcp.request('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'discard', session_id: sessionId, instance },
    _meta: { 'claudecode/toolUseId': `toolu_plugin_${crypto.randomUUID()}` },
  });
}

test('Scenario 1: Full 3-way ping-pong relay (Claude Code <-> Codex Desktop <-> Antigravity) with real mod inbox queue and isolated ledgers', async t => {
  const h = await createScenarioHarness(t);
  const csrfToken = `s1-csrf-${crypto.randomUUID()}`;
  const cliLogFile = path.join(h.root, 's1-ag-cli.jsonl');
  const fakeBin = createCrossPlatformFakeBinary(path.join(h.root, 'fake-bin'), fakeCliPath);

  const agConvId = 'ag-s1-main-conv';
  const ls = await startMockLsServer(h, {
    csrfToken,
    conversations: new Map([
      [agConvId, { conversationId: agConvId, annotations: { title: 'AG Relay Chat', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-07T05:00:00Z' }],
    ]),
  });

  // Real Antigravity sidecar publishing TLS-PSK host proxy
  await spawnSidecar(h, { lsAddress: ls.lsAddress, csrfToken, fakeBin, cliLogFile });

  // Real Claude registry + Codex Desktop pipe
  const claude = await setupClaudeRegistry(h, { name: 'Claude Relay' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s1-thread', title: 'Codex Relay' });

  // Spawn 3 real MCP servers: Claude Code, Codex Desktop (parentProxy so ppid != Claude pid), Antigravity (exact live Desktop env: ZERO ANTIGRAVITY_*)
  const claudeMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  const codexMcp = await spawnMcpClient(h, {
    parentProxy: true,
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
      CODEX_THREAD_ID: codex.threadId,
    }),
    clientInfo: { name: 'codex-desktop', version: '1.0.0' },
  });

  const agMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
    }),
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });

  // Direction 1: Claude -> Antigravity
  const clToAg = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: agConvId,
      message: 'Ping from Claude to Antigravity',
      message_id: 's1-cl-to-ag',
    },
  });
  assert.equal(clToAg.result.isError, undefined, JSON.stringify(clToAg.result));
  assert.equal(clToAg.result.structuredContent.delivery.status, 'submitted');

  // Parse <cross-session-message from-kind="claude" from-id="..."> from real CLI delivery
  const agCalls1 = readJsonl(cliLogFile);
  assert.equal(agCalls1.length, 1);
  const fromMatch = agCalls1[0].content.match(/<cross-session-message from-kind="claude" from-id="([^"]+)" bridge-message="([^"]+)">/);
  assert.ok(fromMatch, `missing cross-session-message header in: ${agCalls1[0].content}`);
  assert.equal(fromMatch[1], claude.sessionId);
  assert.equal(fromMatch[2], 's1-cl-to-ag');
  const parsedClaudeId = fromMatch[1];

  // Direction 2: Antigravity replies back to Claude via real PreToolUse (call_mcp_tool) hook -> Claude mod receiver queue!
  const modInstance = crypto.randomUUID();
  const { claimPromise: agClaimPromise } = await startModReceiverTake(claudeMcp, {
    stateDir: h.stateDir,
    sessionId: claude.sessionId,
    instance: modInstance,
  });

  const agToClArgs = {
    app: 'claude',
    target_id: parsedClaudeId,
    message: 'Pong back from Antigravity to Claude',
    message_id: 's1-ag-to-cl',
  };
  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'send',
    argumentsObj: agToClArgs,
  });
  const agToCl = await agMcp.request('tools/call', { name: 'send', arguments: agToClArgs });
  assert.equal(agToCl.result.isError, undefined, JSON.stringify(agToCl.result));
  assert.equal(agToCl.result.structuredContent.delivery.status, 'submitted');
  assert.equal(agToCl.result.structuredContent.delivery.accepted_into_queue, true);
  assert.deepEqual(agToCl.result.structuredContent.delivery.from, { app: 'antigravity', id: agConvId });

  const agClaim = await agClaimPromise;
  assert.match(agClaim.text, new RegExp(`\\[From Antigravity conversation "${agConvId}"; bridge message "s1-ag-to-cl"\\]`));
  assert.match(agClaim.text, /Pong back from Antigravity to Claude/);
  await settleModClaim(claudeMcp, { sessionId: claude.sessionId, instance: modInstance, id: agClaim.id, accepted: true });

  // Direction 3: Codex Desktop -> Claude (also verified through Claude's active mod receiver queue!)
  const { claimPromise: cxClaimPromise } = await startModReceiverTake(claudeMcp, {
    stateDir: h.stateDir,
    sessionId: claude.sessionId,
    instance: modInstance,
  });
  const cxToCl = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'Ping from Codex Desktop to Claude',
      message_id: 's1-cx-to-cl',
    },
    _meta: { 'openai/threadId': codex.threadId },
  });
  assert.equal(cxToCl.result.isError, undefined, JSON.stringify(cxToCl.result));
  assert.equal(cxToCl.result.structuredContent.delivery.accepted_into_queue, true);
  const cxClaim = await cxClaimPromise;
  const expectedReplyHostSuffix = process.platform === 'darwin' ? '; reply host unverified' : '';
  assert.match(cxClaim.text, new RegExp(`\\[From Codex Desktop task "${codex.threadId}"; bridge message "s1-cx-to-cl"${expectedReplyHostSuffix}\\]`));
  await settleModClaim(claudeMcp, { sessionId: claude.sessionId, instance: modInstance, id: cxClaim.id, accepted: true });
  await discardModInbox(claudeMcp, { sessionId: claude.sessionId, instance: modInstance });

  // Direction 4: Codex Desktop -> Antigravity
  const cxToAg = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: agConvId,
      message: 'Relay from Codex Desktop to Antigravity',
      message_id: 's1-cx-to-ag',
    },
    _meta: { 'openai/threadId': codex.threadId },
  });
  assert.equal(cxToAg.result.isError, undefined, JSON.stringify(cxToAg.result));
  assert.equal(cxToAg.result.structuredContent.delivery.status, 'submitted');
  const agCalls2 = readJsonl(cliLogFile);
  assert.equal(agCalls2.length, 2);
  assert.match(agCalls2[1].content, new RegExp(`from-kind="codex" from-id="${codex.threadId}" bridge-message="s1-cx-to-ag"`));

  // Directions 5 & 6: Claude -> Codex Desktop and Antigravity -> Codex Desktop
  // (Local Desktop pipe on Windows; macOS enforces SSH-only Codex routing when MULTI_AGENT_BRIDGE_SSH_HOST is unset.)
  const agToCxArgs = {
    app: 'codex',
    target_id: codex.threadId,
    message: 'Reply from Antigravity to Codex Desktop',
    message_id: 's1-ag-to-cx',
  };
  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'send',
    argumentsObj: agToCxArgs,
  });

  if (process.platform === 'win32') {
    const clToCx = await claudeMcp.request('tools/call', {
      name: 'send',
      arguments: {
        app: 'codex',
        target_id: codex.threadId,
        message: 'Relay from Claude to Codex Desktop',
        message_id: 's1-cl-to-cx',
      },
    });
    assert.equal(clToCx.result.isError, undefined, JSON.stringify(clToCx.result));
    assert.equal(clToCx.result.structuredContent.delivery.status, 'submitted');

    const agToCx = await agMcp.request('tools/call', { name: 'send', arguments: agToCxArgs });
    assert.equal(agToCx.result.isError, undefined, JSON.stringify(agToCx.result));
    assert.equal(agToCx.result.structuredContent.delivery.status, 'submitted');

    assert.equal(codex.receivedPrompts.length, 2);
    assert.match(codex.receivedPrompts[0].prompt, new RegExp(`session "${claude.sessionId}"; bridge message "s1-cl-to-cx"`));
    assert.match(codex.receivedPrompts[1].prompt, new RegExp(`Antigravity conversation "${agConvId}"; bridge message "s1-ag-to-cx"`));
  } else {
    const clToCxMac = await claudeMcp.request('tools/call', {
      name: 'send',
      arguments: { app: 'codex', target_id: codex.threadId, message: 'macOS SSH policy check', message_id: 's1-cl-to-cx' },
    });
    assert.equal(clToCxMac.result.isError, true);
    assert.equal(clToCxMac.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'setup_incomplete');

    const agToCxMac = await agMcp.request('tools/call', { name: 'send', arguments: agToCxArgs });
    assert.equal(agToCxMac.result.isError, true);
    assert.equal(agToCxMac.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'setup_incomplete');
  }

  // Verify all 3 isolated ledgers via list_deliveries
  const claudeLedger = await claudeMcp.request('tools/call', { name: 'list_deliveries', arguments: {} });
  assert.equal(claudeLedger.result.structuredContent.application, 'claude');
  assert.equal(claudeLedger.result.structuredContent.sender_id, claude.sessionId);
  assert.deepEqual(
    claudeLedger.result.structuredContent.deliveries.map(d => d.message_id).sort(),
    process.platform === 'win32' ? ['s1-cl-to-ag', 's1-cl-to-cx'] : ['s1-cl-to-ag'],
  );

  const codexLedger = await codexMcp.request('tools/call', {
    name: 'list_deliveries',
    arguments: {},
    _meta: { 'openai/threadId': codex.threadId },
  });
  assert.equal(codexLedger.result.structuredContent.application, 'codex');
  assert.equal(codexLedger.result.structuredContent.sender_id, codex.threadId);
  assert.deepEqual(
    codexLedger.result.structuredContent.deliveries.map(d => d.message_id).sort(),
    ['s1-cx-to-ag', 's1-cx-to-cl'],
  );

  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'list_deliveries',
  });
  const agLedger = await agMcp.request('tools/call', { name: 'list_deliveries', arguments: {} });
  assert.equal(agLedger.result.isError, undefined, JSON.stringify(agLedger.result));
  assert.equal(agLedger.result.structuredContent.application, 'antigravity');
  assert.equal(agLedger.result.structuredContent.sender_id, agConvId);
  assert.deepEqual(
    agLedger.result.structuredContent.deliveries.map(d => d.message_id).sort(),
    process.platform === 'win32' ? ['s1-ag-to-cl', 's1-ag-to-cx'] : ['s1-ag-to-cl'],
  );
});

test('Scenario 2: 3 simultaneous parallel Antigravity conversations sharing one MCP process with call_mcp_tool disambiguation and fail-closed list_deliveries', async t => {
  const h = await createScenarioHarness(t);
  const claude = await setupClaudeRegistry(h, { name: 'Claude Target S2' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s2-thread' });
  const hookEnv = cleanBaseEnv(h.root, { MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir });

  // Publish Codex Desktop host on Windows via a real Codex MCP initialize
  if (process.platform === 'win32') {
    const codexMcp = await spawnMcpClient(h, {
      parentProxy: true,
      env: cleanBaseEnv(h.root, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
        CODEX_THREAD_ID: codex.threadId,
      }),
      clientInfo: { name: 'codex-desktop', version: '1.0.0' },
    });
    assert.equal(await codexMcp.close(), 0);
  }

  // One shared real Antigravity MCP process (exact live antigravity-client, ZERO ANTIGRAVITY_* env!)
  const agMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
    }),
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });

  // SessionStart + PreInvocation for Conv A, Conv B, Conv C all within 1 second
  const convA = 'ag-parallel-conv-A';
  const convB = 'ag-parallel-conv-B';
  const convC = 'ag-parallel-conv-C';
  for (const convId of [convA, convB, convC]) {
    for (const hookEventName of ['SessionStart', 'PreInvocation']) {
      const res = await runHookSubprocess({ hookEventName, conversationId: convId, cwd: h.cwd }, { env: hookEnv });
      assert.equal(res.code, 0);
      assert.equal(res.stdout, '{}\n');
    }
  }

  const callersDir = path.join(h.stateDir, 'antigravity-callers');
  const snapshotCallersDir = () => fs.readdirSync(callersDir).sort().map(name => [name, fs.readFileSync(path.join(callersDir, name), 'utf8')]);
  const beforeUnrelated = snapshotCallersDir();
  assert.equal(fs.existsSync(path.join(h.stateDir, 'state.lock')), false, 'lock-free Antigravity hooks must not create state.lock');

  // Unrelated MCP server PreToolUse call_mcp_tool MUST be completely ignored without modifying antigravity-callers/
  await fireCallMcpToolHook(h, {
    conversationId: 'ag-unrelated-github-conv',
    serverName: 'github_github',
    toolName: 'create_issue',
    argumentsObj: { title: 'Unrelated tool call' },
  });
  assert.deepEqual(snapshotCallersDir(), beforeUnrelated, 'unrelated MCP server hook must not touch antigravity-callers/');

  // Conv A -> Claude, Conv B -> Codex (Windows) / Claude (macOS), Conv C -> Claude through ONE shared MCP process
  const argsA = { app: 'claude', target_id: claude.sessionId, message: 'Message from Conv A', message_id: 's2-from-A' };
  const argsB = process.platform === 'win32'
    ? { app: 'codex', target_id: codex.threadId, message: 'Message from Conv B', message_id: 's2-from-B' }
    : { app: 'claude', target_id: claude.sessionId, message: 'Message from Conv B', message_id: 's2-from-B' };
  const argsC = { app: 'claude', target_id: claude.sessionId, message: 'Message from Conv C', message_id: 's2-from-C' };

  await fireCallMcpToolHook(h, { conversationId: convA, toolName: 'send', argumentsObj: argsA });
  const sendA = await agMcp.request('tools/call', { name: 'send', arguments: argsA });
  assert.equal(sendA.result.isError, undefined, JSON.stringify(sendA.result));
  assert.deepEqual(sendA.result.structuredContent.delivery.from, { app: 'antigravity', id: convA });

  await fireCallMcpToolHook(h, { conversationId: convB, toolName: 'send', argumentsObj: argsB });
  const sendB = await agMcp.request('tools/call', { name: 'send', arguments: argsB });
  assert.equal(sendB.result.isError, undefined, JSON.stringify(sendB.result));
  assert.deepEqual(sendB.result.structuredContent.delivery.from, { app: 'antigravity', id: convB });

  await fireCallMcpToolHook(h, { conversationId: convC, toolName: 'send', argumentsObj: argsC });
  const sendC = await agMcp.request('tools/call', { name: 'send', arguments: argsC });
  assert.equal(sendC.result.isError, undefined, JSON.stringify(sendC.result));
  assert.deepEqual(sendC.result.structuredContent.delivery.from, { app: 'antigravity', id: convC });

  // Verify exact sender headers arrived at destinations
  const claudeReceivedTexts = claude.claudePipe.messages
    .filter(m => m.message?.type === 'user')
    .map(m => m.message.message.content);
  assert.ok(claudeReceivedTexts.some(text => text.includes(`Antigravity conversation "${convA}"`) && text.includes('Message from Conv A')));
  assert.ok(claudeReceivedTexts.some(text => text.includes(`Antigravity conversation "${convC}"`) && text.includes('Message from Conv C')));
  if (process.platform === 'win32') {
    assert.equal(codex.receivedPrompts.length, 1);
    assert.match(codex.receivedPrompts[0].prompt, new RegExp(`Antigravity conversation "${convB}".*s2-from-B`));
  } else {
    assert.ok(claudeReceivedTexts.some(text => text.includes(`Antigravity conversation "${convB}"`) && text.includes('Message from Conv B')));
  }

  // Verify sequential identical list_deliveries({}) and bridge_doctor({}) across Conv A, Conv B, Conv C succeed cleanly
  // (atomic single-use PreToolUse consumption eliminates cross-conversation collisions without unique limit workarounds!)
  for (const [convId, expectedId] of [
    [convA, 's2-from-A'],
    [convB, 's2-from-B'],
    [convC, 's2-from-C'],
  ]) {
    await fireCallMcpToolHook(h, {
      conversationId: convId,
      toolName: 'list_deliveries',
      argumentsObj: {},
    });
    const led = await agMcp.request('tools/call', { name: 'list_deliveries', arguments: {} });
    assert.equal(led.result.isError, undefined, JSON.stringify(led.result));
    assert.equal(led.result.structuredContent.sender_id, convId);
    assert.deepEqual(led.result.structuredContent.deliveries.map(d => d.message_id), [expectedId]);

    await fireCallMcpToolHook(h, {
      conversationId: convId,
      toolName: 'bridge_doctor',
      argumentsObj: {},
    });
    const doc = await agMcp.request('tools/call', { name: 'bridge_doctor', arguments: {} });
    assert.equal(doc.result.isError, undefined, JSON.stringify(doc.result));
    assert.equal(doc.result.structuredContent.application, 'antigravity');
  }

  // Cross-app list_conversations({ app: 'codex' }) works even without a pending Antigravity PreToolUse hook (Chaos C2)
  if (process.platform === 'win32') {
    const listedCodex = await agMcp.request('tools/call', { name: 'list_conversations', arguments: { app: 'codex' } });
    assert.equal(listedCodex.result.isError, undefined, JSON.stringify(listedCodex.result));
    assert.equal(listedCodex.result.structuredContent.app, 'codex');
    assert.equal(listedCodex.result.structuredContent.conversations.some(c => c.id === codex.threadId), true);
  }

  // Simultaneous unconsumed identical list_deliveries({}) from Conv A and Conv B without distinct toolCallId in _meta MUST fail closed!
  await fireCallMcpToolHook(h, { conversationId: convA, toolName: 'list_deliveries', argumentsObj: {} });
  await fireCallMcpToolHook(h, { conversationId: convB, toolName: 'list_deliveries', argumentsObj: {} });
  const ambiguousList = await agMcp.request('tools/call', { name: 'list_deliveries', arguments: {} });
  assert.equal(ambiguousList.result.isError, true);
  assert.equal(ambiguousList.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'caller_unverified');
});

test('Scenario 3: Claude Code launched inside Antigravity integrated terminal stays Claude, sends cross-app, receives via claude_mod_inbox, and publishes no duplicate host', async t => {
  const h = await createScenarioHarness(t);
  const csrfToken = `s3-csrf-${crypto.randomUUID()}`;
  const cliLogFile = path.join(h.root, 's3-ag-cli.jsonl');
  const fakeBin = createCrossPlatformFakeBinary(path.join(h.root, 'fake-bin'), fakeCliPath);
  const agConvId = 'ag-s3-target';

  const ls = await startMockLsServer(h, {
    csrfToken,
    conversations: new Map([
      [agConvId, { conversationId: agConvId, annotations: { title: 'AG S3 Target', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });

  // Separate live Antigravity sidecar serving the Antigravity surface
  const sidecar = await spawnSidecar(h, { lsAddress: ls.lsAddress, csrfToken, fakeBin, cliLogFile });

  const claude = await setupClaudeRegistry(h, { name: 'Claude In AG Terminal' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s3-thread' });
  if (process.platform === 'win32') {
    const codexMcp = await spawnMcpClient(h, {
      parentProxy: true,
      env: cleanBaseEnv(h.root, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
        CODEX_THREAD_ID: codex.threadId,
      }),
      clientInfo: { name: 'codex-desktop', version: '1.0.0' },
    });
    assert.equal(await codexMcp.close(), 0);
  }

  // Claude Code MCP launched inside Antigravity's integrated terminal inherits ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN!
  // (Deliberately omit CLAUDE_CODE_MESSAGING_SOCKET too, relying on clientInfo + <ppid>.json!)
  const claudeMcp = await spawnMcpClient(h, {
    cwd: fakeBin.cwd,
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: fakeBin.binPath,
      FAKE_ANTIGRAVITY_LOG_FILE: cliLogFile,
      FAKE_ANTIGRAVITY_MODE: 'ok',
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  // Verify Claude MCP did NOT publish a duplicate entry in antigravity-host.json!
  const hostRegistry = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'antigravity-host.json'), 'utf8'));
  const registeredPids = [hostRegistry.pid, ...(hostRegistry.hosts ?? []).map(entry => entry.pid)];
  assert.deepEqual(registeredPids, [sidecar.pid], 'Claude MCP with inherited ANTIGRAVITY_* must not publish a duplicate host');

  // Verify Claude identifies as claude via bridge_doctor
  const doc = await claudeMcp.request('tools/call', { name: 'bridge_doctor', arguments: {} });
  assert.equal(doc.result.isError, undefined, JSON.stringify(doc.result));
  assert.equal(doc.result.structuredContent.application, 'claude');

  // Verify Claude sends to Antigravity cleanly as Claude
  const sentAg = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: agConvId, message: 'From Claude in AG terminal', message_id: 's3-cl-ag' },
  });
  assert.equal(sentAg.result.isError, undefined, JSON.stringify(sentAg.result));
  assert.deepEqual(sentAg.result.structuredContent.delivery.from, { app: 'claude', id: claude.sessionId });
  assert.equal(readJsonl(cliLogFile).length, 1);

  // Verify Claude sends to Codex cleanly (Windows local pipe; macOS SSH-only check)
  if (process.platform === 'win32') {
    const sentCx = await claudeMcp.request('tools/call', {
      name: 'send',
      arguments: { app: 'codex', target_id: codex.threadId, message: 'From Claude in AG terminal to Codex', message_id: 's3-cl-cx' },
    });
    assert.equal(sentCx.result.isError, undefined, JSON.stringify(sentCx.result));
    assert.equal(codex.receivedPrompts.length, 1);
  }

  // Verify Claude receives via claude_mod_inbox from an Antigravity peer!
  const modInstance = crypto.randomUUID();
  const { claimPromise } = await startModReceiverTake(claudeMcp, {
    stateDir: h.stateDir,
    sessionId: claude.sessionId,
    instance: modInstance,
  });

  const agMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
    }),
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });
  const replyArgs = { app: 'claude', target_id: claude.sessionId, message: 'Inbound to Claude in AG terminal', message_id: 's3-ag-cl' };
  await fireCallMcpToolHook(h, { conversationId: agConvId, toolName: 'send', argumentsObj: replyArgs });
  const inbound = await agMcp.request('tools/call', { name: 'send', arguments: replyArgs });
  assert.equal(inbound.result.isError, undefined, JSON.stringify(inbound.result));
  assert.equal(inbound.result.structuredContent.delivery.accepted_into_queue, true);

  const claim = await claimPromise;
  assert.match(claim.text, /Inbound to Claude in AG terminal/);
  await settleModClaim(claudeMcp, { sessionId: claude.sessionId, instance: modInstance, id: claim.id, accepted: true });
  await discardModInbox(claudeMcp, { sessionId: claude.sessionId, instance: modInstance });
});

test('Scenario 4: Codex Desktop panel (bridge_panel, panel_send, panel_history) coexists cleanly with Antigravity messaging and zero RECORD_INVALID warnings', async t => {
  const h = await createScenarioHarness(t);
  const csrfToken = `s4-csrf-${crypto.randomUUID()}`;
  const cliLogFile = path.join(h.root, 's4-ag-cli.jsonl');
  const fakeBin = createCrossPlatformFakeBinary(path.join(h.root, 'fake-bin'), fakeCliPath);
  const agConvId = 'ag-s4-peer';

  const ls = await startMockLsServer(h, {
    csrfToken,
    conversations: new Map([
      [agConvId, { conversationId: agConvId, annotations: { title: 'AG Panel Coexist', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  await spawnSidecar(h, { lsAddress: ls.lsAddress, csrfToken, fakeBin, cliLogFile });

  const claude = await setupClaudeRegistry(h, { name: 'Claude For Panel' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s4-panel-thread' });
  const codexMeta = { 'openai/threadId': codex.threadId };

  const codexMcp = await spawnMcpClient(h, {
    parentProxy: true,
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
      CODEX_THREAD_ID: codex.threadId,
    }),
    clientInfo: { name: 'codex-desktop', version: '1.0.0' },
  });

  // Open bridge_panel
  const panel = await codexMcp.request('tools/call', { name: 'bridge_panel', arguments: {}, _meta: codexMeta });
  assert.equal(panel.result.isError, undefined, JSON.stringify(panel.result));
  assert.equal(panel.result.structuredContent.owner_thread_id, codex.threadId);
  assert.equal(panel.result.structuredContent.sessions.some(s => s.session_id === claude.sessionId), true);

  // Send to Antigravity via send({ app: 'antigravity' })
  const sendAg = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: agConvId, message: 'Codex task to Antigravity', message_id: 's4-cx-ag' },
    _meta: codexMeta,
  });
  assert.equal(sendAg.result.isError, undefined, JSON.stringify(sendAg.result));
  assert.equal(sendAg.result.structuredContent.delivery.status, 'submitted');
  assert.equal(readJsonl(cliLogFile).length, 1);

  // Send manually to Claude via panel_send
  const manualRes = await codexMcp.request('tools/call', {
    name: 'panel_send',
    arguments: { session_id: claude.sessionId, message: 'Manual user message to Claude', message_id: 's4-manual-cl' },
    _meta: codexMeta,
  });
  assert.equal(manualRes.result.isError, undefined, JSON.stringify(manualRes.result));
  assert.equal(manualRes.result.structuredContent.delivery.status, 'submitted');
  assert.equal(manualRes.result.structuredContent.manual, true);
  assert.equal(manualRes.result.structuredContent.notice_status, 'submitted');

  // panel_history shows Claude message with ZERO RECORD_INVALID warnings
  const history = await codexMcp.request('tools/call', {
    name: 'panel_history',
    arguments: { session_id: claude.sessionId },
    _meta: codexMeta,
  });
  assert.equal(history.result.isError, undefined, JSON.stringify(history.result));
  assert.deepEqual(history.result.structuredContent.warnings, [], 'panel_history must have zero warnings alongside to_antigravity records');
  assert.deepEqual(history.result.structuredContent.messages.map(m => m.id), ['s4-manual-cl']);
  assert.equal(history.result.structuredContent.messages[0].manual, true);

  // list_deliveries shows BOTH deliveries cleanly
  const deliveries = await codexMcp.request('tools/call', { name: 'list_deliveries', arguments: {}, _meta: codexMeta });
  assert.equal(deliveries.result.isError, undefined, JSON.stringify(deliveries.result));
  assert.deepEqual(
    deliveries.result.structuredContent.deliveries.map(d => d.message_id).sort(),
    ['s4-cx-ag', 's4-manual-cl'],
  );
});

test('Scenario 5: 3 simultaneous Antigravity surfaces (App + IDE + CLI) merge newest-first, route across 404 failover, and stay resilient after CLI sidecar outage', async t => {
  const h = await createScenarioHarness(t);
  const fakeBin = createCrossPlatformFakeBinary(path.join(h.root, 'fake-bin'), fakeCliPath);

  const appLog = path.join(h.root, 's5-app.jsonl');
  const ideLog = path.join(h.root, 's5-ide.jsonl');
  const cliLog = path.join(h.root, 's5-cli.jsonl');

  // App LS: 20 older conversations
  const appConvs = new Map();
  for (let i = 1; i <= 20; i++) {
    const id = `app-conv-${String(i).padStart(2, '0')}`;
    const minute = String(i).padStart(2, '0');
    appConvs.set(id, {
      conversationId: id,
      annotations: { title: `App Chat ${i}`, archived: false },
      state: { runState: 'RUN_STATE_IDLE' },
      updatedAt: `2026-12-01T00:${minute}:00Z`,
    });
  }
  // IDE LS: 3 brand-new conversations
  const ideConvs = new Map([
    ['ide-conv-1', { conversationId: 'ide-conv-1', annotations: { title: 'IDE Chat 1', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T10:00:00Z' }],
    ['ide-conv-2', { conversationId: 'ide-conv-2', annotations: { title: 'IDE Chat 2', archived: false }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T10:01:00Z' }],
    ['ide-conv-3', { conversationId: 'ide-conv-3', annotations: { title: 'IDE Chat 3', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T10:02:00Z' }],
  ]);
  // CLI LS: 2 newest conversations
  const cliConvs = new Map([
    ['cli-conv-1', { conversationId: 'cli-conv-1', annotations: { title: 'CLI Chat 1', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-07T05:00:00Z' }],
    ['cli-conv-2', { conversationId: 'cli-conv-2', annotations: { title: 'CLI Chat 2', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-07T05:01:00Z' }],
  ]);

  const cliLs = await startMockLsServer(h, { csrfToken: 's5-csrf-cli', conversations: cliConvs });
  const ideLs = await startMockLsServer(h, { csrfToken: 's5-csrf-ide', conversations: ideConvs });
  const appLs = await startMockLsServer(h, { csrfToken: 's5-csrf-app', conversations: appConvs });

  // Register CLI first, IDE second, App LAST (adversarial order: App LS is primary in antigravity-host.json!)
  const cliSidecar = await spawnSidecar(h, { lsAddress: cliLs.lsAddress, csrfToken: 's5-csrf-cli', fakeBin, cliLogFile: cliLog });
  await delay(25);
  await spawnSidecar(h, { lsAddress: ideLs.lsAddress, csrfToken: 's5-csrf-ide', fakeBin, cliLogFile: ideLog });
  await delay(25);
  await spawnSidecar(h, { lsAddress: appLs.lsAddress, csrfToken: 's5-csrf-app', fakeBin, cliLogFile: appLog });

  const claude = await setupClaudeRegistry(h, { name: 'Claude 3-Surface' });
  const claudeMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  // list_conversations({ app: 'antigravity', limit: 20 }) puts the 2 CLI + 3 IDE newest conversations FIRST!
  const listBefore = await claudeMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity', limit: 20 },
  });
  assert.equal(listBefore.result.isError, undefined, JSON.stringify(listBefore.result));
  const idsBefore = listBefore.result.structuredContent.conversations.map(c => c.id);
  assert.equal(idsBefore.length, 20);
  assert.deepEqual(idsBefore.slice(0, 5), ['cli-conv-2', 'cli-conv-1', 'ide-conv-3', 'ide-conv-2', 'ide-conv-1']);
  assert.equal(idsBefore[5], 'app-conv-20');

  // Send to an IDE conversation (running -> accepted_into_queue: true) and a CLI conversation across 404 failover from App LS
  const sendIde = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: 'ide-conv-2', message: 'Routed to IDE', message_id: 's5-to-ide' },
  });
  assert.equal(sendIde.result.isError, undefined, JSON.stringify(sendIde.result));
  assert.equal(sendIde.result.structuredContent.delivery.accepted_into_queue, true);
  assert.equal(readJsonl(ideLog).length, 1);
  assert.equal(readJsonl(appLog).length, 0);

  const sendCli = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: 'cli-conv-1', message: 'Routed to CLI', message_id: 's5-to-cli' },
  });
  assert.equal(sendCli.result.isError, undefined, JSON.stringify(sendCli.result));
  assert.equal(readJsonl(cliLog).length, 1);

  // Simulate abrupt CLI sidecar crash (hard kill) -> App & IDE remain completely functional and listing stays resilient!
  await cliSidecar.stop({ hard: true });

  const listAfter = await claudeMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity', limit: 20 },
  });
  assert.equal(listAfter.result.isError, undefined, JSON.stringify(listAfter.result));
  const idsAfter = listAfter.result.structuredContent.conversations.map(c => c.id);
  assert.equal(idsAfter.length, 20);
  assert.deepEqual(idsAfter.slice(0, 3), ['ide-conv-3', 'ide-conv-2', 'ide-conv-1']);
  assert.equal(idsAfter.some(id => id.startsWith('cli-conv-')), false);

  const sendAppAfter = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: 'app-conv-20', message: 'App alive after CLI outage', message_id: 's5-app-after' },
  });
  assert.equal(sendAppAfter.result.isError, undefined, JSON.stringify(sendAppAfter.result));
  assert.equal(readJsonl(appLog).length, 1);

  const sendIdeAfter = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'antigravity', target_id: 'ide-conv-1', message: 'IDE alive after CLI outage', message_id: 's5-ide-after' },
  });
  assert.equal(sendIdeAfter.result.isError, undefined, JSON.stringify(sendIdeAfter.result));
  assert.equal(readJsonl(ideLog).length, 2);
});

test('Scenario 6: Antigravity before sidecar is enabled handles pre-init server/discover, sends outbound via call_mcp_tool hooks, and bridge_doctor guides enabling sidecar', async t => {
  const h = await createScenarioHarness(t);
  const claude = await setupClaudeRegistry(h, { name: 'Claude Target S6' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s6-thread' });

  if (process.platform === 'win32') {
    const codexMcp = await spawnMcpClient(h, {
      parentProxy: true,
      env: cleanBaseEnv(h.root, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
        CODEX_THREAD_ID: codex.threadId,
      }),
      clientInfo: { name: 'codex-desktop', version: '1.0.0' },
    });
    assert.equal(await codexMcp.close(), 0);
  }

  // Verify NO antigravity-host.json exists in stateDir
  assert.equal(fs.existsSync(path.join(h.stateDir, 'antigravity-host.json')), false);

  // Real Antigravity MCP process with NO ANTIGRAVITY_* env and NO autoInit so we can probe pre-init server/discover
  const agMcp = await spawnMcpClient(h, {
    autoInit: false,
    env: cleanBaseEnv(h.root, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
    }),
  });

  // 1. Pre-init server/discover returns clean JSON-RPC -32601 (Method not found.)
  const discover = await agMcp.request('server/discover', {});
  assert.equal(discover.error?.code, -32601);
  assert.equal(discover.error?.message, 'Method not found.');

  // 2. initialize with live Antigravity clientInfo succeeds
  const initReply = await agMcp.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });
  assert.ok(initReply.error === undefined, 'MCP initialization failed');
  agMcp.notify('notifications/initialized', {});

  // 3. Outbound send({ app: 'claude' }) SUCCEEDS via PreToolUse (call_mcp_tool) hook without any sidecar!
  const agConvId = 'ag-s6-no-sidecar';
  const sendClArgs = {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Outbound to Claude without sidecar',
    message_id: 's6-ag-cl',
  };
  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'send',
    argumentsObj: sendClArgs,
  });
  const sentCl = await agMcp.request('tools/call', { name: 'send', arguments: sendClArgs });
  assert.equal(sentCl.result.isError, undefined, JSON.stringify(sentCl.result));
  assert.equal(sentCl.result.structuredContent.delivery.status, 'submitted');
  assert.deepEqual(sentCl.result.structuredContent.delivery.from, { app: 'antigravity', id: agConvId });

  // 4. Outbound send({ app: 'codex' }) SUCCEEDS on Windows (and verifies SSH-only policy on macOS) without any sidecar!
  const sendCxArgs = {
    app: 'codex',
    target_id: codex.threadId,
    message: 'Outbound to Codex without sidecar',
    message_id: 's6-ag-cx',
  };
  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'send',
    argumentsObj: sendCxArgs,
  });
  const sentCx = await agMcp.request('tools/call', { name: 'send', arguments: sendCxArgs });
  if (process.platform === 'win32') {
    assert.equal(sentCx.result.isError, undefined, JSON.stringify(sentCx.result));
    assert.equal(sentCx.result.structuredContent.delivery.status, 'submitted');
    assert.equal(codex.receivedPrompts.length, 1);
  } else {
    assert.equal(sentCx.result.isError, true);
    assert.equal(sentCx.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'setup_incomplete');
  }

  // 5. bridge_doctor reports application: 'antigravity', ready: false, and guides starting the Antigravity bridge host
  await fireCallMcpToolHook(h, {
    conversationId: agConvId,
    toolName: 'bridge_doctor',
  });
  const doc = await agMcp.request('tools/call', { name: 'bridge_doctor', arguments: {} });
  assert.equal(doc.result.isError, undefined, JSON.stringify(doc.result));
  assert.equal(doc.result.structuredContent.application, 'antigravity');
  assert.equal(doc.result.structuredContent.ready, false);
  assert.equal(doc.result.structuredContent.checks.find(c => c.name === 'caller')?.status, 'pass');
  assert.equal(doc.result.structuredContent.checks.find(c => c.name === 'antigravity_host')?.status, 'fail');
  assert.equal(doc.result.structuredContent.diagnosis?.reason, 'route_unavailable');
  assert.match(doc.result.structuredContent.diagnosis?.next_action ?? '', /multi-agent-bridge-host.*config\.json/i);
  assert.match(doc.result.structuredContent.diagnosis?.next_action ?? '', /antigravity-host\.mjs/i);
  assert.doesNotMatch(doc.result.structuredContent.diagnosis?.next_action ?? '', /Automations/i);
  assert.match(doc.result.structuredContent.diagnosis?.next_action ?? '', /outbound sends.*hooks/i);
});
