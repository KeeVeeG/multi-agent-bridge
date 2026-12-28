import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { probeAntigravityHost } from '../../lib/providers/antigravity/host.mjs';
import { readProcessStart, stopProcessProbe } from '../../lib/providers/claude/process.mjs';
import { canonicalClaudeSocket } from '../../lib/providers/claude/sessions.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from '../native-helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hostScript = path.join(repoRoot, 'scripts', 'antigravity-host.mjs');
const mcpScript = path.join(repoRoot, 'scripts', 'mcp.mjs');
const hookScript = path.join(repoRoot, 'hooks', 'antigravity-caller.mjs');
const fakeCliPath = path.join(repoRoot, 'test', 'fixtures', 'fake-antigravity-cli.mjs');

const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

function cleanBaseEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('MULTI_AGENT_BRIDGE_') ||
      key.startsWith('CLAUDE_CODEX_BRIDGE_') ||
      key.startsWith('CODEX_CLAUDE_BRIDGE_') ||
      key.startsWith('ANTIGRAVITY_') ||
      key.startsWith('CLAUDE_CODE_MESSAGING_') ||
      key === 'CODEX_APP_TOOLS_PIPE_PATH' ||
      key === 'CODEX_THREAD_ID'
    ) {
      delete env[key];
    }
  }
  env.MULTI_AGENT_BRIDGE_DAEMON = 'off';
  return { ...env, ...overrides };
}

function createCrossPlatformFakeBinary(dir, scriptPath) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    // Exercise real Windows .bat shim parsing -> process.execPath + 'agentapi' prefix arg,
    // loading dir/agentapi.js (CJS) which imports fake-antigravity-cli.mjs with shell:false.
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

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(intervalMs);
  }
}

async function startMockLsServer(t, { csrfToken, conversations }) {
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
      requests.push({ url: req.url, headers: { ...req.headers }, body });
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
  t.after(close);
  return { lsAddress: `127.0.0.1:${server.address().port}`, requests, close };
}

async function spawnMcpClient(t, { env, cwd = repoRoot, clientInfo = { name: 'integration-test', version: '1.0.0' } }) {
  const child = spawn(process.execPath, [mcpScript], {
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
    }, 15_000);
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
      try { child.kill(); } catch {}
      return exitPromise;
    });
  };
  t.after(close);

  const initReply = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
  assert.ok(initReply.error === undefined, 'MCP initialization failed');
  notify('notifications/initialized', {});

  return { pid: child.pid, request, initReply, close };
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

test('multi-process Antigravity bridge integration across sidecar, Claude Code, Codex Desktop, and Antigravity MCP servers', async t => {
  t.after(() => stopProcessProbe());
  const fixture = await nativeFixture(t);
  const csrfToken = `integration-csrf-${crypto.randomUUID()}`;
  const cliLogFile = path.join(fixture.root, 'integration-cli.jsonl');
  const fakeBin = createCrossPlatformFakeBinary(path.join(fixture.root, 'fake-bin'), fakeCliPath);

  // 1. Local mock ConversationService Connect HTTP server
  const conversations = new Map([
    ['ag-idle-1', { conversationId: 'ag-idle-1', annotations: { title: 'Idle Antigravity', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, projectId: 'proj-main', updatedAt: '2026-12-06T10:00:00Z' }],
    ['ag-running-2', { conversationId: 'ag-running-2', annotations: { title: 'Running Antigravity', archived: false }, state: { runState: 'RUN_STATE_RUNNING' }, projectId: 'proj-main', updatedAt: '2026-12-06T10:01:00Z' }],
    ['ag-archived-3', { conversationId: 'ag-archived-3', annotations: { title: 'Archived Antigravity', archived: true }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['ag-caller-9', { conversationId: 'ag-caller-9', annotations: { title: 'Caller Antigravity', archived: false }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await startMockLsServer(t, { csrfToken, conversations });

  // Register a real Claude session bound to this test runner's real OS PID & start token
  const registryDir = path.join(fixture.root, 'claude-registry');
  fs.mkdirSync(registryDir, { recursive: true });
  const claudePipe = await mockPipe(t);
  const claudeSessionId = crypto.randomUUID();
  const realStart = await readProcessStart(process.pid);
  assert.ok(realStart?.start, 'readProcessStart must return current process start token');
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: claudeSessionId,
    entrypoint: 'cli',
    procStart: realStart.start,
    pidDomain,
    messagingSocketPath: claudePipe.pipePath,
    cwd: fixture.cwd,
    name: 'Real Mock Claude',
    version: '2.1.335',
    status: 'idle',
  }));
  const claudeKeyHash = crypto.createHash('sha256').update(canonicalClaudeSocket(claudePipe.pipePath)).digest('hex');
  const claudeToken = '3'.repeat(32);
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${claudeKeyHash}.key`), JSON.stringify({
    peerToken: claudeToken,
    procStartFt: realStart.start,
    pidDomain,
  }));

  // Real mock Codex Desktop framed pipe
  const codexThreadId = `codex-thread-${crypto.randomUUID().slice(0, 8)}`;
  const codexReceivedPrompts = [];
  const codexPipe = await mockPipe(t, {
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
                threads: [{ id: codexThreadId, kind: 'codex', hostId: 'local', title: 'Mock Codex Desktop', status: 'idle', cwd: fixture.cwd }],
              }),
            }],
          },
        }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'send_message_to_thread') {
        codexReceivedPrompts.push(message.params.arguments);
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: 'sent' }] },
        }));
      }
    },
  });

  // 2. Real scripts/antigravity-host.mjs sidecar child process (--exit-on-stdin-close)
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  const sidecarEnv = cleanBaseEnv({
    MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
    ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: fakeBin.binPath,
    FAKE_ANTIGRAVITY_LOG_FILE: cliLogFile,
    FAKE_ANTIGRAVITY_MODE: 'ok',
  });
  const sidecar = spawn(process.execPath, [hostScript, '--exit-on-stdin-close'], {
    cwd: fakeBin.cwd,
    env: sidecarEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  sidecar.stderr.resume();
  const sidecarClosed = new Promise(resolve => sidecar.once('close', resolve));
  t.after(async () => {
    if (sidecar.exitCode === null) {
      try { sidecar.stdin.end(); } catch {}
      await raceWithTimeout(sidecarClosed, 5000, () => { try { sidecar.kill(); } catch {} });
    }
  });

  await waitFor(() => {
    if (!fs.existsSync(hostFile)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
      return parsed.pid === sidecar.pid;
    } catch {
      return false;
    }
  }, { label: 'sidecar antigravity-host.json publication' });

  const rawSidecarRegistry = fs.readFileSync(hostFile, 'utf8');
  assert.equal(rawSidecarRegistry.includes(csrfToken), false, 'sidecar registry must never contain CSRF token');
  assert.equal(rawSidecarRegistry.includes(ls.lsAddress), false, 'sidecar registry must never contain LS address');
  assert.doesNotMatch(rawSidecarRegistry, /ANTIGRAVITY_CSRF_TOKEN|ANTIGRAVITY_LS_ADDRESS/);

  // 3. Real scripts/mcp.mjs child process for Claude Code (ZERO ANTIGRAVITY_* env!)
  const claudeMcp = await spawnMcpClient(t, {
    env: cleanBaseEnv({
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: registryDir,
      CLAUDE_CODE_MESSAGING_SOCKET: claudePipe.pipePath,
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });
  assert.equal(claudeMcp.initReply.result.serverInfo.name, 'multi-agent-bridge');
  const expectedVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  assert.equal(claudeMcp.initReply.result.serverInfo.version, expectedVersion);

  const claudeListAg = await claudeMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity' },
  });
  assert.equal(claudeListAg.result.isError, undefined, JSON.stringify(claudeListAg.result));
  assert.deepEqual(
    claudeListAg.result.structuredContent.conversations.map(c => c.id).sort(),
    ['ag-caller-9', 'ag-idle-1', 'ag-running-2'],
  );

  // Send to idle Antigravity with metacharacters via TLS-PSK host proxy
  const specialBody = 'Claude -> AG & | %PATH% "quotes"\nLine 2';
  const claudeSendIdle = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: 'ag-idle-1',
      message: specialBody,
      message_id: 'int-claude-ag-idle',
    },
  });
  assert.equal(claudeSendIdle.result.isError, undefined, JSON.stringify(claudeSendIdle.result));
  assert.equal(claudeSendIdle.result.structuredContent.delivery.status, 'submitted');
  assert.equal(claudeSendIdle.result.structuredContent.delivery.accepted_into_queue, undefined);
  assert.equal(readJsonl(cliLogFile).length, 1);
  assert.match(readJsonl(cliLogFile)[0].content, new RegExp(`from-kind="claude" from-id="${claudeSessionId}"`));
  assert.equal(readJsonl(cliLogFile)[0].content.includes(specialBody), true);
  assert.equal(readJsonl(cliLogFile)[0].hasConversationIdEnv, false);
  assert.equal(readJsonl(cliLogFile)[0].hasProjectIdEnv, false);

  // Idempotent replay does NOT invoke CLI again
  const claudeReplay = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: 'ag-idle-1',
      message: specialBody,
      message_id: 'int-claude-ag-idle',
    },
  });
  assert.equal(claudeReplay.result.structuredContent.outcome.reason, 'already_submitted');
  assert.equal(readJsonl(cliLogFile).length, 1);

  // Send to running Antigravity -> accepted_into_queue: true
  const claudeSendRunning = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: 'ag-running-2',
      message: 'Queued to running Antigravity',
      message_id: 'int-claude-ag-running',
    },
  });
  assert.equal(claudeSendRunning.result.structuredContent.delivery.status, 'submitted');
  assert.equal(claudeSendRunning.result.structuredContent.delivery.accepted_into_queue, true);
  assert.equal(readJsonl(cliLogFile).length, 2);

  // 404 target rejected BEFORE CLI runs
  const claudeSend404 = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: 'ag-nonexistent-404',
      message: 'Should never fire CLI',
    },
  });
  assert.equal(claudeSend404.result.isError, true);
  assert.equal(claudeSend404.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'target_unavailable');
  assert.equal(readJsonl(cliLogFile).length, 2);
  assert.equal(await claudeMcp.close(), 0);

  // 4. Real scripts/mcp.mjs child process for Codex Desktop (ZERO ANTIGRAVITY_* env!)
  const emptyRegistryDir = path.join(fixture.root, 'empty-reg-for-codex');
  fs.mkdirSync(emptyRegistryDir, { recursive: true });
  const codexMcp = await spawnMcpClient(t, {
    env: cleanBaseEnv({
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: emptyRegistryDir,
      CODEX_APP_TOOLS_PIPE_PATH: codexPipe.pipePath,
      CODEX_THREAD_ID: codexThreadId,
    }),
    clientInfo: { name: 'codex-desktop', version: '1.0.0' },
  });

  const codexListAg = await codexMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity' },
    _meta: { 'openai/threadId': codexThreadId },
  });
  assert.equal(codexListAg.result.isError, undefined, JSON.stringify(codexListAg.result));
  assert.equal(codexListAg.result.structuredContent.conversations.length, 3);

  const codexSendAg = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: 'ag-idle-1',
      message: 'Hello Antigravity from Codex Desktop!',
      message_id: 'int-codex-ag-1',
    },
    _meta: { 'openai/threadId': codexThreadId },
  });
  assert.equal(codexSendAg.result.isError, undefined, JSON.stringify(codexSendAg.result));
  assert.equal(codexSendAg.result.structuredContent.delivery.status, 'submitted');
  assert.equal(readJsonl(cliLogFile).length, 3);
  assert.match(readJsonl(cliLogFile)[2].content, new RegExp(`from-kind="codex" from-id="${codexThreadId}"`));
  assert.equal(await codexMcp.close(), 0);

  // Close standalone sidecar via stdin EOF -> exits 0 and cleans up antigravity-host.json!
  sidecar.stdin.end();
  const sidecarExit = await raceWithTimeout(sidecarClosed, 10_000, () => {
    throw new Error(`Sidecar failed to exit on stdin close`);
  });
  assert.equal(sidecarExit, 0);
  assert.equal(fs.existsSync(hostFile), false, 'antigravity-host.json must be removed on clean sidecar shutdown');

  // 5 & 6. Real scripts/mcp.mjs child process for Antigravity (auto-starts TLS-PSK host on initialize!)
  const agMcp = await spawnMcpClient(t, {
    cwd: fakeBin.cwd,
    env: cleanBaseEnv({
      MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: registryDir,
      ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: fakeBin.binPath,
      FAKE_ANTIGRAVITY_LOG_FILE: cliLogFile,
      FAKE_ANTIGRAVITY_MODE: 'ok',
    }),
    clientInfo: { name: 'antigravity', version: '1.0.0' },
  });

  // Verify auto-started host inside scripts/mcp.mjs published antigravity-host.json without LS secrets
  assert.equal(fs.existsSync(hostFile), true, 'Antigravity MCP server must auto-start and publish antigravity-host.json');
  const autoHostRaw = fs.readFileSync(hostFile, 'utf8');
  assert.equal(JSON.parse(autoHostRaw).pid, agMcp.pid);
  assert.equal(autoHostRaw.includes(csrfToken), false);
  assert.equal(autoHostRaw.includes(ls.lsAddress), false);
  const externalProbe = await probeAntigravityHost({ stateDir: fixture.stateDir, env: {} });
  assert.equal(externalProbe.mode, 'host');
  assert.equal(externalProbe.reachable, true);
  assert.equal(externalProbe.binaryAvailable, true);

  // Run real hooks/antigravity-caller.mjs child process to record active conversation
  const hookEnv = cleanBaseEnv({ MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });
  const hookRes = await runHookSubprocess(
    { hookEventName: 'PreInvocation', conversationId: 'ag-caller-9', cwd: fixture.cwd },
    { env: hookEnv },
  );
  assert.equal(hookRes.code, 0);
  assert.equal(hookRes.stdout, '{}\n');

  // Antigravity -> Claude (list_conversations + PreInvocation-only fail closed + PreToolUse hook + _meta)
  const agListClaude = await agMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'claude' },
  });
  assert.equal(agListClaude.result.isError, undefined, JSON.stringify(agListClaude.result));
  assert.equal(agListClaude.result.structuredContent.conversations.some(c => c.id === claudeSessionId), true);

  const agSendClaudeArgs = {
    app: 'claude',
    target_id: claudeSessionId,
    message: 'Hello Claude from Antigravity via hook!',
    message_id: 'int-ag-claude-hook',
  };
  // PreInvocation alone MUST fail closed for send (HIGH-1)
  const agSendWithoutPtu = await agMcp.request('tools/call', {
    name: 'send',
    arguments: agSendClaudeArgs,
  });
  assert.equal(agSendWithoutPtu.result.isError, true);
  assert.equal(agSendWithoutPtu.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'caller_unverified');

  const ptuClaude = await runHookSubprocess(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-caller-9',
      toolCall: {
        id: 'call_int_ag_claude',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: agSendClaudeArgs },
      },
    },
    { env: hookEnv, args: ['--event=PreToolUse'] },
  );
  assert.equal(ptuClaude.code, 0);
  assert.equal(ptuClaude.stdout, '');

  const agSendClaudeViaHook = await agMcp.request('tools/call', {
    name: 'send',
    arguments: agSendClaudeArgs,
  });
  assert.equal(agSendClaudeViaHook.result.isError, undefined, JSON.stringify(agSendClaudeViaHook.result));
  assert.deepEqual(agSendClaudeViaHook.result.structuredContent.delivery.from, { app: 'antigravity', id: 'ag-caller-9' });
  assert.match(
    claudePipe.messages.at(-1).message.message.content,
    /\[From Antigravity conversation "ag-caller-9"; bridge message "int-ag-claude-hook"\]/,
  );

  const agSendClaudeViaMeta = await agMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'claude',
      target_id: claudeSessionId,
      message: 'Hello Claude from Antigravity via _meta!',
      message_id: 'int-ag-claude-meta',
    },
    _meta: { 'com.google.antigravity/conversationId': 'ag-idle-1' },
  });
  assert.equal(agSendClaudeViaMeta.result.isError, undefined, JSON.stringify(agSendClaudeViaMeta.result));
  assert.deepEqual(agSendClaudeViaMeta.result.structuredContent.delivery.from, { app: 'antigravity', id: 'ag-idle-1' });

  // Antigravity -> Codex (local Desktop pipe on Windows; SSH-only policy check on macOS)
  if (process.platform === 'win32') {
    const agListCodex = await agMcp.request('tools/call', {
      name: 'list_conversations',
      arguments: { app: 'codex' },
    });
    assert.equal(agListCodex.result.isError, undefined, JSON.stringify(agListCodex.result));
    assert.equal(agListCodex.result.structuredContent.conversations.some(c => c.id === codexThreadId), true);

    const agSendCodexArgs = {
      app: 'codex',
      target_id: codexThreadId,
      message: 'Hello Codex from Antigravity!',
      message_id: 'int-ag-codex-1',
    };
    const ptuCodex = await runHookSubprocess(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'ag-caller-9',
        toolCall: {
          id: 'call_int_ag_codex',
          name: 'call_mcp_tool',
          args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: agSendCodexArgs },
        },
      },
      { env: hookEnv, args: ['--event=PreToolUse'] },
    );
    assert.equal(ptuCodex.code, 0);
    assert.equal(ptuCodex.stdout, '');

    const agSendCodex = await agMcp.request('tools/call', {
      name: 'send',
      arguments: agSendCodexArgs,
    });
    assert.equal(agSendCodex.result.isError, undefined, JSON.stringify(agSendCodex.result));
    assert.deepEqual(agSendCodex.result.structuredContent.delivery.from, { app: 'antigravity', id: 'ag-caller-9' });
    assert.equal(codexReceivedPrompts.length, 1);
    assert.match(codexReceivedPrompts[0].prompt, /\[From Antigravity conversation "ag-caller-9"; bridge message "int-ag-codex-1"\]/);
  } else {
    const macCodexList = await agMcp.request('tools/call', {
      name: 'list_conversations',
      arguments: { app: 'codex' },
    });
    assert.equal(macCodexList.result.isError, true);
    assert.equal(macCodexList.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'setup_incomplete');
  }

  // list_deliveries for Antigravity caller (requires PreToolUse hook -> ag-caller-9, isolated from ag-idle-1)
  const ptuDeliveries = await runHookSubprocess(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-caller-9',
      toolCall: {
        id: 'call_int_ag_deliv',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'list_deliveries', Arguments: {} },
      },
    },
    { env: hookEnv, args: ['--event=PreToolUse'] },
  );
  assert.equal(ptuDeliveries.code, 0);
  assert.equal(ptuDeliveries.stdout, '');

  const agDeliveries = await agMcp.request('tools/call', {
    name: 'list_deliveries',
    arguments: {},
  });
  assert.equal(agDeliveries.result.isError, undefined, JSON.stringify(agDeliveries.result));
  assert.equal(agDeliveries.result.structuredContent.application, 'antigravity');
  assert.equal(agDeliveries.result.structuredContent.sender_id, 'ag-caller-9');
  const deliveryIds = agDeliveries.result.structuredContent.deliveries.map(d => d.message_id);
  assert.ok(deliveryIds.includes('int-ag-claude-hook'));
  if (process.platform === 'win32') assert.ok(deliveryIds.includes('int-ag-codex-1'));
  assert.equal(deliveryIds.includes('int-ag-claude-meta'), false, 'ag-idle-1 deliveries must stay isolated');

  // bridge_doctor for Antigravity caller
  const agDoctor = await agMcp.request('tools/call', {
    name: 'bridge_doctor',
    arguments: {},
  });
  assert.equal(agDoctor.result.isError, undefined, JSON.stringify(agDoctor.result));
  assert.equal(agDoctor.result.structuredContent.application, 'antigravity');
  assert.equal(agDoctor.result.structuredContent.ready, true);
  assert.equal(agDoctor.result.structuredContent.checks.find(c => c.name === 'antigravity_host')?.status, 'pass');
  assert.equal(agDoctor.result.structuredContent.checks.find(c => c.name === 'antigravity_binary')?.status, 'pass');
  assert.equal(agDoctor.result.structuredContent.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');

  // Clean shutdown of Antigravity scripts/mcp.mjs unpublishes its auto-started antigravity-host.json!
  assert.equal(await agMcp.close(), 0);
  assert.equal(fs.existsSync(hostFile), false, 'auto-started antigravity-host.json must be removed on MCP shutdown');
});
