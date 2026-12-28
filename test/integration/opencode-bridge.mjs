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
import { OPENCODE_META_KEY } from '../../lib/providers/opencode/caller.mjs';
import { deterministicPromptId } from '../../lib/providers/opencode/client.mjs';
import { basicAuthHeader } from '../../lib/providers/opencode/service.mjs';
import { encodeFrame, messageTool, mockPipe } from '../native-helpers.mjs';
import { runFixtureChild } from '../fixture-child.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const testRoot = path.join(repoRoot, 'work', 'opencode-integration');
const hostScript = path.join(repoRoot, 'scripts', 'antigravity-host.mjs');
const installScript = path.join(repoRoot, 'scripts', 'install.mjs');
const mcpScript = path.join(repoRoot, 'scripts', 'mcp.mjs');
const hookScript = path.join(repoRoot, 'hooks', 'antigravity-caller.mjs');
const fakeCliPath = path.join(repoRoot, 'test', 'fixtures', 'fake-antigravity-cli.mjs');
const expectedVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;

const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * Isolated integration harness with strict LIFO teardown:
 * child processes stop first, then mock servers/pipes close, then process probe stops,
 * and temp directories are removed last (preventing Windows EBUSY/handle leaks).
 */
async function createScenarioHarness(t) {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, 'scenario-'));
  const stateDir = path.join(root, 'state');
  const cwd = path.join(root, 'workspace with spaces');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true });
  if (process.platform !== 'win32') {
    fs.chmodSync(stateDir, 0o700);
  }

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

function cleanBaseEnv(h, overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith('MULTI_AGENT_BRIDGE_') ||
      upper.startsWith('CLAUDE_CODEX_BRIDGE_') ||
      upper.startsWith('CODEX_CLAUDE_BRIDGE_') ||
      upper.startsWith('ANTIGRAVITY_') ||
      upper.startsWith('CLAUDE_CODE_MESSAGING_') ||
      upper.startsWith('OPENCODE_') ||
      upper === 'CODEX_APP_TOOLS_PIPE_PATH' ||
      upper === 'CODEX_THREAD_ID' ||
      upper === 'CLAUDE_CONFIG_DIR' ||
      upper === 'CODEX_HOME' ||
      upper === 'XDG_STATE_HOME' ||
      upper === 'XDG_CONFIG_HOME' ||
      upper === 'NODE_DEBUG' ||
      upper === 'NODE_DEBUG_NATIVE' ||
      upper === 'NODE_USE_ENV_PROXY' ||
      upper === 'HTTP_PROXY' ||
      upper === 'HTTPS_PROXY' ||
      upper === 'ALL_PROXY' ||
      upper === 'NO_PROXY'
    ) {
      delete env[key];
    }
  }
  env.MULTI_AGENT_BRIDGE_DAEMON = 'off';
  env.CLAUDE_CONFIG_DIR = path.join(h.root, 'claude-config');
  env.CODEX_HOME = path.join(h.root, 'codex-home');
  env.XDG_CONFIG_HOME = path.join(h.root, 'xdg-config');
  env.XDG_STATE_HOME = path.join(h.root, 'xdg-state-empty');
  return { ...env, ...overrides };
}

function writeServiceRegistration(xdgStateHome, { url, pid = process.pid, version = '2.5.0', password = '', username } = {}) {
  const ocStateDir = path.join(xdgStateHome, 'opencode');
  fs.mkdirSync(ocStateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(ocStateDir, 0o700);
  const serviceFile = path.join(ocStateDir, 'service.json');
  const payload = {
    url,
    pid,
    ...(version !== undefined ? { version } : {}),
    ...(password ? { password } : {}),
    ...(username ? { username } : {}),
  };
  fs.writeFileSync(serviceFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(serviceFile, 0o600);
  return { ocStateDir, serviceFile };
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

/**
 * Realistic loopback OpenCode v2.5.0 protocol HTTP server:
 * - Basic Auth `opencode:<password>`
 * - GET /api/info -> { version: '2.5.0', pid } (or 404 in v1Mode)
 * - GET /api/session with parentID=null, archived=false, order=desc, limit, and cursor pagination
 * - GET /api/session/active
 * - GET /api/session/:id
 * - POST /api/session/:id/prompt with native idempotency on `id`, 409 conflict on cross-session or content reuse,
 *   and per-session queue tracking
 */
async function startMockOpenCodeServer(h, {
  password = `oc-secret-${crypto.randomUUID()}`,
  username = 'opencode',
  version = '2.5.0',
  pid = process.pid,
  v1Mode = false,
  sessions = new Map(),
  active = {},
  maxPageSize = null,
  stallList = false,
  stallPrompt = false,
  onStallList = null,
  onStallPrompt = null,
} = {}) {
  const sockets = new Set();
  const requests = [];
  const listQueries = [];
  const prompts = [];
  const postAttempts = [];
  const promptsById = new Map();
  const queuedBySession = new Map();
  const expectedAuth = password ? basicAuthHeader(username, password) : null;

  const state = {
    v1Mode,
    stallList,
    stallPrompt,
    onStallList,
    onStallPrompt,
    maxPageSize,
    active: { ...active },
  };

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null, body });

      if (req.method === 'GET' && req.url === '/api/info') {
        if (state.v1Mode) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
          return;
        }
        if (expectedAuth && req.headers.authorization !== expectedAuth) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version, pid }));
        return;
      }

      if (expectedAuth && req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
        return;
      }

      if (req.method === 'GET' && req.url === '/api/session/active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: state.active }));
        return;
      }

      if (req.method === 'GET' && (req.url === '/api/session' || req.url.startsWith('/api/session?'))) {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        listQueries.push(Object.fromEntries(parsed.searchParams.entries()));
        if (state.stallList) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          state.onStallList?.(req, res);
          return;
        }

        let items = [...sessions.values()];
        if (parsed.searchParams.get('parentID') === 'null') {
          items = items.filter(entry => entry.parentID === undefined || entry.parentID === null || entry.parentID === '');
        }
        if (parsed.searchParams.get('archived') === 'false') {
          items = items.filter(entry => !entry.archived && !entry.time?.archived);
        }
        const order = parsed.searchParams.get('order') ?? 'desc';
        items.sort((a, b) => {
          const ta = Number(a.time?.updated ?? 0);
          const tb = Number(b.time?.updated ?? 0);
          return order === 'asc' ? ta - tb : tb - ta;
        });

        let offset = 0;
        const rawCursor = parsed.searchParams.get('cursor');
        if (rawCursor !== null) {
          const match = /^oc_offset_(\d+)$/.exec(rawCursor);
          if (!match) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'invalid_cursor' } }));
            return;
          }
          offset = Number.parseInt(match[1], 10);
        }
        const reqLimit = Number.parseInt(parsed.searchParams.get('limit') ?? '20', 10);
        const clamped = Number.isInteger(reqLimit) && reqLimit > 0 ? Math.min(reqLimit, 100) : 20;
        const pageSize = state.maxPageSize ? Math.min(clamped, state.maxPageSize) : clamped;
        const page = items.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        const nextCursor = nextOffset < items.length ? `oc_offset_${nextOffset}` : null;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: page, cursor: { next: nextCursor } }));
        return;
      }

      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(req.url);
      if (req.method === 'POST' && promptMatch) {
        const sessionId = decodeURIComponent(promptMatch[1]);
        postAttempts.push({ sessionId, body });
        if (state.stallPrompt) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          state.onStallPrompt?.(req, res, { sessionId, body });
          return;
        }
        const found = sessions.get(sessionId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found' } }));
          return;
        }
        if (found.archived || found.time?.archived) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'session_archived', message: 'Session is archived' } }));
          return;
        }
        if (!body || typeof body.id !== 'string' || !body.id.startsWith('msg_') || typeof body.text !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'invalid_prompt' } }));
          return;
        }

        const existing = promptsById.get(body.id);
        if (existing) {
          if (existing.sessionId !== sessionId) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: { code: 'message_conflict', message: 'Message ID already belongs to another session' },
            }));
            return;
          }
          if (existing.text !== body.text) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: { code: 'message_conflict', message: 'Message ID already exists with different text' },
            }));
            return;
          }
          // Native OpenCode idempotent replay on identical (sessionId, id, text): 200 OK without duplicating queue.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { id: body.id, status: 'queued', replayed: true } }));
          return;
        }

        const entry = { sessionId, ...body };
        promptsById.set(body.id, entry);
        prompts.push(entry);
        const queue = queuedBySession.get(sessionId) ?? [];
        queue.push(entry);
        queuedBySession.set(sessionId, queue);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: body.id, status: 'queued' } }));
        return;
      }

      if (req.method === 'GET' && req.url.startsWith('/api/session/')) {
        const sessionId = decodeURIComponent(req.url.slice('/api/session/'.length));
        const found = sessions.get(sessionId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: found }));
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

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    username,
    password,
    version,
    pid,
    state,
    sessions,
    requests,
    listQueries,
    prompts,
    postAttempts,
    promptsById,
    queuedBySession,
    close,
  };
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
  const registryDir = path.join(h.root, `claude-registry-${crypto.randomUUID().slice(0, 8)}`);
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
  const keyHash = sha256(canonicalClaudeSocket(claudePipe.pipePath));
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: '5'.repeat(32),
    [process.platform === 'win32' ? 'procStartFt' : 'procStart']: realStart.start,
    pidDomain,
  }));
  const userFrames = () => claudePipe.messages.filter(m => m.message?.type === 'user');
  return { registryDir, sessionId, claudePipe, userFrames };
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
  const env = cleanBaseEnv(h, {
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
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    try { child.stdin.end(); } catch {}
    return await raceWithTimeout(closed, 10_000, () => {
      try { child.kill('SIGKILL'); } catch {}
      return closed;
    });
  };
  h.registerCleanup(stop);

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
  scriptPath = mcpScript,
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
  const args = parentProxy ? ['-e', proxyCode, scriptPath] : [scriptPath];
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
  const cancelledIds = new Set();
  const unexpectedReplies = [];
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
      if (msg.id !== undefined && cancelledIds.has(msg.id)) {
        unexpectedReplies.push(msg);
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  let nextId = 1;
  const notify = (method, params = {}) => {
    if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const startRequest = (method, params = {}, { timeoutMs = 20_000 } = {}) => {
    const id = nextId++;
    let settled = false;
    let resolveFn;
    let rejectFn;
    let timer;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
      if (exited) {
        settled = true;
        reject(new Error(`MCP process already exited (code ${exitCode})`));
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, timeoutMs);
      pending.set(id, {
        resolve(msg) {
          settled = true;
          resolve(msg);
        },
        reject(err) {
          settled = true;
          reject(err);
        },
        timer,
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const cancel = (reason = 'integration-test-cancel') => {
      cancelledIds.add(id);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        pending.delete(id);
        resolveFn(null);
      }
      notify('notifications/cancelled', { requestId: id, reason });
    };
    return { id, promise, cancel };
  };

  const request = (method, params = {}, options) => startRequest(method, params, options).promise;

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

  return {
    pid: child.pid,
    request,
    startRequest,
    notify,
    initReply,
    close,
    getUnexpectedReplies: () => [...unexpectedReplies],
  };
}

function runSubprocess(scriptPath, args, { env, cwd = repoRoot, stdinText } = {}) {
  return runFixtureChild([scriptPath, ...args], {
    cwd, env, stdinText, idleMs: 20_000,
    outputDir: scriptPath === installScript ? env.OPENCODE_CONFIG_DIR : undefined,
  });
}

async function fireCallMcpToolHook(h, {
  conversationId,
  serverName = 'multi-agent-bridge_multi-agent-bridge',
  toolName,
  argumentsObj,
  toolCallId = `call_${crypto.randomUUID().slice(0, 12)}`,
}) {
  const res = await runSubprocess(hookScript, ['--event=PreToolUse'], {
    env: cleanBaseEnv(h, { MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir }),
    stdinText: JSON.stringify({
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
    }),
  });
  assert.equal(res.code, 0, 'PreToolUse hook failed');
  assert.equal(res.stdout, '');
  return res;
}

test('Scenario 1: Real --opencode staged install, standalone staged boot from opencode.json, live bridge_doctor, and peer discovery', async t => {
  const h = await createScenarioHarness(t);
  const ocConfigDir = path.join(h.root, 'opencode-config');
  const xdgStateHome = path.join(h.root, 'xdg-state');
  fs.mkdirSync(ocConfigDir, { recursive: true });

  // Pre-seed opencode.json with custom keys, an unrelated v1 flat mcp entry, an existing v2 server,
  // and a legacy flat multi-agent-bridge entry to verify preservation + migration.
  const configPath = path.join(ocConfigDir, 'opencode.json');
  fs.writeFileSync(configPath, `${JSON.stringify({
    $schema: 'https://custom.example/opencode.schema.json',
    model: 'anthropic/claude-sonnet-4-5',
    mcp: {
      'legacy-v1-server': { type: 'local', command: ['npx', 'some-v1-server'] },
      'multi-agent-bridge': { type: 'local', command: ['node', '/old/v1/mcp.mjs'] },
      servers: {
        'existing-v2-server': { type: 'remote', url: 'https://mcp.example.com' },
      },
    },
  }, null, 2)}\n`);

  const claude = await setupClaudeRegistry(h, { name: 'Claude Peer S1' });
  const rootSesId = 'ses_s1_root_main';
  const ocServer = await startMockOpenCodeServer(h, {
    sessions: new Map([
      [rootSesId, {
        id: rootSesId,
        title: 'OpenCode S1 Main',
        location: { directory: h.cwd },
        projectID: 'proj-s1',
        time: { updated: Date.now() },
      }],
    ]),
  });
  const { serviceFile } = writeServiceRegistration(xdgStateHome, {
    url: ocServer.url,
    pid: ocServer.pid,
    version: ocServer.version,
    password: ocServer.password,
  });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(serviceFile).mode & 0o777, 0o600, 'service.json must be 0600 on POSIX');
  }

  // Run real `node scripts/install.mjs --opencode` subprocess against isolated OPENCODE_CONFIG_DIR & XDG_STATE_HOME.
  const unpinnedSecret = 'NEVER_PIN_OPENCODE_PASSWORD_S1';
  const installRes = await runSubprocess(installScript, ['--opencode'], {
    env: cleanBaseEnv(h, {
      OPENCODE_CONFIG_DIR: ocConfigDir,
      XDG_STATE_HOME: xdgStateHome,
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      OPENCODE_SERVER_PASSWORD: unpinnedSecret,
    }),
  });
  assert.equal(installRes.code, 0, 'OpenCode fixture install failed');
  assert.match(installRes.stdout, /Updated OpenCode MCP configuration/);
  assert.match(installRes.stdout, /opencode service restart/);

  // Verify opencode.json preserved unrelated v1/v2 entries, migrated legacy flat key, and pinned zero secrets.
  const rawConfig = fs.readFileSync(configPath, 'utf8');
  assert.equal(rawConfig.includes(unpinnedSecret), false, 'opencode.json must never contain OPENCODE_SERVER_PASSWORD');
  assert.equal(rawConfig.includes(ocServer.password), false, 'opencode.json must never contain service.json password');
  const ocConfig = JSON.parse(rawConfig);
  assert.equal(ocConfig.$schema, 'https://custom.example/opencode.schema.json');
  assert.equal(ocConfig.model, 'anthropic/claude-sonnet-4-5');
  assert.deepEqual(ocConfig.mcp['legacy-v1-server'], { type: 'local', command: ['npx', 'some-v1-server'] });
  assert.equal(Object.hasOwn(ocConfig.mcp, 'multi-agent-bridge'), false, 'legacy flat multi-agent-bridge key must be removed');
  assert.deepEqual(ocConfig.mcp.servers['existing-v2-server'], { type: 'remote', url: 'https://mcp.example.com' });

  const serverEntry = ocConfig.mcp.servers['multi-agent-bridge'];
  assert.equal(serverEntry.type, 'local');
  assert.equal(serverEntry.codemode, false);
  assert.equal(serverEntry.protocol, 'legacy');
  assert.equal(serverEntry.command[0], 'node');
  const stagedRuntimeDir = path.join(ocConfigDir, 'multi-agent-bridge');
  const expectedStagedScript = path.join(stagedRuntimeDir, 'scripts', 'mcp.mjs');
  assert.equal(serverEntry.command[1], expectedStagedScript.replace(/\\/g, '/'));
  assert.equal(fs.existsSync(expectedStagedScript), true);
  assert.equal(fs.existsSync(path.join(ocConfigDir, 'skills', 'bridge', 'SKILL.md')), true);
  assert.equal(serverEntry.environment.MULTI_AGENT_BRIDGE_CLIENT, 'opencode');
  assert.equal(serverEntry.environment.MULTI_AGENT_BRIDGE_STATE_DIR, path.resolve(h.stateDir));
  assert.equal(serverEntry.environment.MULTI_AGENT_BRIDGE_INSTALL_ROOT, stagedRuntimeDir);

  // Boot the STAGED <opencodeConfigDir>/multi-agent-bridge/scripts/mcp.mjs directly from opencode.json's exact command & environment!
  const stagedMcp = await spawnMcpClient(h, {
    scriptPath: serverEntry.command[1],
    cwd: h.cwd,
    env: cleanBaseEnv(h, {
      XDG_STATE_HOME: xdgStateHome,
      ...serverEntry.environment,
    }),
    clientInfo: { name: 'opencode', version: '2.5.0' },
  });
  assert.equal(stagedMcp.initReply.result.serverInfo.name, 'multi-agent-bridge');
  assert.equal(stagedMcp.initReply.result.serverInfo.version, expectedVersion);

  const toolsReply = await stagedMcp.request('tools/list', {});
  assert.equal(toolsReply.error, undefined);
  const toolNames = toolsReply.result.tools.map(tool => tool.name);
  assert.ok(toolNames.includes('list_conversations'));
  assert.ok(toolNames.includes('send'));
  assert.ok(toolNames.includes('list_deliveries'));
  assert.ok(toolNames.includes('bridge_doctor'));
  assert.equal(toolNames.includes('claude_mod_inbox'), false, 'OpenCode client must not receive claude_mod_inbox');

  // Verify peer discovery from the staged OpenCode MCP server first (also warms WindowsProcessHelper before bridge_doctor's sub-budget).
  const listClaude = await stagedMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'claude' },
    _meta: { [OPENCODE_META_KEY]: rootSesId },
  });
  assert.equal(listClaude.result.isError, undefined, JSON.stringify(listClaude.result));
  assert.equal(listClaude.result.structuredContent.conversations.some(c => c.id === claude.sessionId), true);

  // Call live bridge_doctor with _meta['ai.opencode/sessionID'] alongside live Claude peer.
  const doctorReply = await stagedMcp.request('tools/call', {
    name: 'bridge_doctor',
    arguments: {},
    _meta: { [OPENCODE_META_KEY]: rootSesId },
  });
  assert.equal(doctorReply.result.isError, undefined, JSON.stringify(doctorReply.result));
  const doc = doctorReply.result.structuredContent;
  assert.equal(doc.application, 'opencode');
  assert.equal(doc.ready, true, JSON.stringify(doc));
  assert.equal(doc.checks.find(c => c.name === 'caller')?.status, 'pass');
  assert.equal(doc.checks.find(c => c.name === 'opencode_service')?.status, 'pass');
  assert.equal(doc.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');
  assert.equal(JSON.stringify(doctorReply).includes(ocServer.password), false, 'bridge_doctor must never leak OpenCode password');

  assert.equal(await stagedMcp.close(), 0);
});

test('Scenario 2: Real bidirectional 4-app cross-messaging (OpenCode <-> Antigravity, Claude, Codex), same-route replay, multi-sender shared message_id, and native 409 conflict', async t => {
  const h = await createScenarioHarness(t);
  const xdgStateHome = path.join(h.root, 'xdg-state');
  const csrfToken = `s2-csrf-${crypto.randomUUID()}`;
  const cliLogFile = path.join(h.root, 's2-ag-cli.jsonl');
  const fakeBin = createCrossPlatformFakeBinary(path.join(h.root, 'fake-bin'), fakeCliPath);

  // 1. Live loopback OpenCode v2.5.0 server backed by 0600 service.json
  const rootSesId = 'ses_s2_root_1';
  const rootSesId2 = 'ses_s2_root_2';
  const childSesId = 'ses_s2_child_hidden';
  const archivedSesId = 'ses_s2_arch_hidden';
  const now = Date.now();
  const ocServer = await startMockOpenCodeServer(h, {
    sessions: new Map([
      [rootSesId, { id: rootSesId, title: 'OpenCode Primary', location: { directory: h.cwd }, projectID: 'proj-oc', time: { updated: now } }],
      [rootSesId2, { id: rootSesId2, title: 'OpenCode Secondary', location: { directory: h.cwd }, projectID: 'proj-oc', time: { updated: now - 5_000 } }],
      [childSesId, { id: childSesId, parentID: rootSesId, title: 'OpenCode Hidden Child', time: { updated: now } }],
      [archivedSesId, { id: archivedSesId, title: 'OpenCode Hidden Archived', time: { updated: now, archived: now - 100 } }],
    ]),
    active: { [rootSesId]: { type: 'running' } },
  });
  writeServiceRegistration(xdgStateHome, {
    url: ocServer.url,
    pid: ocServer.pid,
    version: ocServer.version,
    password: ocServer.password,
  });

  // 2. Live Antigravity TLS-PSK sidecar host + Claude inbox + Codex Desktop pipe
  const agConvId = 'ag-s2-main';
  const ls = await startMockLsServer(h, {
    csrfToken,
    conversations: new Map([
      [agConvId, { conversationId: agConvId, annotations: { title: 'AG S2 Main', archived: false }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-09T10:00:00Z' }],
    ]),
  });
  await spawnSidecar(h, { lsAddress: ls.lsAddress, csrfToken, fakeBin, cliLogFile });
  const claude = await setupClaudeRegistry(h, { name: 'Claude S2' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s2-task', title: 'Codex S2' });

  // 3. Spawn 4 real scripts/mcp.mjs child processes concurrently sharing ONE state directory
  const emptyRegistryDir = path.join(h.root, 'empty-reg-codex');
  fs.mkdirSync(emptyRegistryDir, { recursive: true });
  const [opencodeMcp, agMcp, claudeMcp, codexMcp] = await Promise.all([
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'opencode', version: '2.5.0' },
    }),
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
    }),
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'claude-code', version: '2.1.335' },
    }),
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: emptyRegistryDir,
        CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
        CODEX_THREAD_ID: codex.threadId,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'codex-desktop', version: '1.0.0' },
    }),
  ]);

  const ocMeta = { [OPENCODE_META_KEY]: rootSesId };
  const codexMeta = { 'openai/threadId': codex.threadId };

  // A. OpenCode -> Antigravity (via real TLS-PSK sidecar host -> fake-antigravity-cli)
  const ocToAg = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'antigravity',
      target_id: agConvId,
      message: 'Hello Antigravity from OpenCode!',
      message_id: 's2-oc-to-ag',
    },
    _meta: ocMeta,
  });
  assert.equal(ocToAg.result.isError, undefined, JSON.stringify(ocToAg.result));
  assert.equal(ocToAg.result.structuredContent.delivery.status, 'submitted');
  assert.deepEqual(ocToAg.result.structuredContent.delivery.from, { app: 'opencode', id: rootSesId });
  const agCalls = readJsonl(cliLogFile);
  assert.equal(agCalls.length, 1);
  assert.equal(agCalls[0].title, 'Bridge message from OpenCode');
  assert.match(agCalls[0].content, new RegExp(`<cross-session-message from-kind="opencode" from-id="${rootSesId}" bridge-message="s2-oc-to-ag">`));
  assert.ok(agCalls[0].content.includes('Hello Antigravity from OpenCode!'));

  // B. OpenCode -> Claude inbox (verifies `[From OpenCode session "..."]` framing!)
  const ocToCl = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'Hello Claude from OpenCode!',
      message_id: 's2-oc-to-cl',
    },
    _meta: ocMeta,
  });
  assert.equal(ocToCl.result.isError, undefined, JSON.stringify(ocToCl.result));
  assert.equal(ocToCl.result.structuredContent.delivery.status, 'submitted');
  assert.deepEqual(ocToCl.result.structuredContent.delivery.from, { app: 'opencode', id: rootSesId });
  const claudeFrames = claude.userFrames();
  assert.equal(claudeFrames.length, 1);
  assert.match(claudeFrames[0].message.message.content, new RegExp(`\\[From OpenCode session "${rootSesId}"; bridge message "s2-oc-to-cl"\\]`));
  assert.match(claudeFrames[0].message.message.content, new RegExp(`from-name="OpenCode session ${rootSesId}"`));
  assert.ok(claudeFrames[0].message.message.content.includes('Hello Claude from OpenCode!'));

  // C. OpenCode -> Codex Desktop (local pipe on Windows; macOS enforces SSH-only policy)
  const ocToCx = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'codex',
      target_id: codex.threadId,
      message: 'Hello Codex from OpenCode!',
      message_id: 's2-oc-to-cx',
    },
    _meta: ocMeta,
  });
  if (process.platform === 'win32') {
    assert.equal(ocToCx.result.isError, undefined, JSON.stringify(ocToCx.result));
    assert.equal(ocToCx.result.structuredContent.delivery.status, 'submitted');
    assert.equal(codex.receivedPrompts.length, 1);
    assert.match(codex.receivedPrompts[0].prompt, new RegExp(`^\\[From OpenCode session "${rootSesId}"; bridge message "s2-oc-to-cx"\\]`));
  } else {
    assert.equal(ocToCx.result.isError, true);
    assert.equal(ocToCx.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'setup_incomplete');
  }

  // D. list_deliveries from OpenCode MCP verifies isolated OpenCode sender ledger
  const ocDeliveries = await opencodeMcp.request('tools/call', {
    name: 'list_deliveries',
    arguments: {},
    _meta: ocMeta,
  });
  assert.equal(ocDeliveries.result.isError, undefined, JSON.stringify(ocDeliveries.result));
  assert.equal(ocDeliveries.result.structuredContent.application, 'opencode');
  assert.equal(ocDeliveries.result.structuredContent.sender_id, rootSesId);
  assert.deepEqual(
    ocDeliveries.result.structuredContent.deliveries.map(d => d.message_id).sort(),
    process.platform === 'win32' ? ['s2-oc-to-ag', 's2-oc-to-cl', 's2-oc-to-cx'] : ['s2-oc-to-ag', 's2-oc-to-cl'],
  );

  // E. Peer MCP lists OpenCode root sessions (verifying parentID=null, archived=false, running/idle status)
  const codexListOc = await codexMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'opencode' },
    _meta: codexMeta,
  });
  assert.equal(codexListOc.result.isError, undefined, JSON.stringify(codexListOc.result));
  assert.deepEqual(
    codexListOc.result.structuredContent.conversations.map(c => [c.id, c.status]),
    [[rootSesId, 'running'], [rootSesId2, 'idle']],
  );
  assert.equal(ocServer.listQueries.at(-1).parentID, 'null');
  assert.equal(ocServer.listQueries.at(-1).archived, 'false');

  // F. Codex Desktop -> OpenCode with message_id: 'shared-1'
  const codexSendOc = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId,
      message: 'Hello OpenCode from Codex!',
      message_id: 'shared-1',
    },
    _meta: codexMeta,
  });
  assert.equal(codexSendOc.result.isError, undefined, JSON.stringify(codexSendOc.result));
  assert.equal(codexSendOc.result.structuredContent.delivery.status, 'submitted');
  assert.equal(codexSendOc.result.structuredContent.delivery.accepted_into_queue, true);
  assert.equal(ocServer.prompts.length, 1);
  const expectedCodexPromptId = deterministicPromptId('shared-1', { fromKind: 'codex', fromId: codex.threadId });
  assert.match(expectedCodexPromptId, /^msg_bridge_[0-9a-f]{32}$/);
  assert.equal(ocServer.prompts[0].id, expectedCodexPromptId);
  assert.equal(ocServer.prompts[0].delivery, 'queue');
  assert.equal(ocServer.prompts[0].resume, true);
  assert.equal(ocServer.prompts[0].metadata.bridge_from_app, 'codex');
  assert.equal(ocServer.prompts[0].metadata.bridge_from_id, codex.threadId);
  assert.match(ocServer.prompts[0].text, new RegExp(`<cross-session-message from-kind="codex" from-id="${codex.threadId}" bridge-message="shared-1">`));

  // G. Same-route retry with identical message_id replays cleanly without duplicating a prompt
  const codexReplay = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId,
      message: 'Hello OpenCode from Codex!',
      message_id: 'shared-1',
    },
    _meta: codexMeta,
  });
  assert.equal(codexReplay.result.isError, undefined, JSON.stringify(codexReplay.result));
  assert.equal(codexReplay.result.structuredContent.outcome.reason, 'already_submitted');
  assert.equal(codexReplay.result.structuredContent.delivery.accepted_into_queue, true);
  assert.equal(ocServer.postAttempts.length, 1, 'same-route replay must not issue a second POST /prompt');
  assert.equal(ocServer.prompts.length, 1);

  // H. Distinct senders (Claude AND Antigravity) sending IDENTICAL message_id: 'shared-1' to the SAME OpenCode session
  // produce distinct msg_bridge_* prompt IDs (all delivered, zero collision!).
  const claudeSendOc = await claudeMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId,
      message: 'Hello OpenCode from Claude with shared-1!',
      message_id: 'shared-1',
    },
  });
  assert.equal(claudeSendOc.result.isError, undefined, JSON.stringify(claudeSendOc.result));
  assert.equal(claudeSendOc.result.structuredContent.delivery.status, 'submitted');
  assert.equal(claudeSendOc.result.structuredContent.delivery.accepted_into_queue, true);

  const agSendOcArgs = {
    app: 'opencode',
    target_id: rootSesId,
    message: 'Hello OpenCode from Antigravity with shared-1!',
    message_id: 'shared-1',
  };
  await fireCallMcpToolHook(h, { conversationId: agConvId, toolName: 'send', argumentsObj: agSendOcArgs });
  const agSendOc = await agMcp.request('tools/call', { name: 'send', arguments: agSendOcArgs });
  assert.equal(agSendOc.result.isError, undefined, JSON.stringify(agSendOc.result));
  assert.equal(agSendOc.result.structuredContent.delivery.status, 'submitted');
  assert.equal(agSendOc.result.structuredContent.delivery.accepted_into_queue, true);

  const expectedClaudePromptId = deterministicPromptId('shared-1', { fromKind: 'claude', fromId: claude.sessionId });
  const expectedAgPromptId = deterministicPromptId('shared-1', { fromKind: 'antigravity', fromId: agConvId });
  assert.equal(new Set([expectedCodexPromptId, expectedClaudePromptId, expectedAgPromptId]).size, 3);
  assert.deepEqual(
    ocServer.queuedBySession.get(rootSesId).map(p => p.id),
    [expectedCodexPromptId, expectedClaudePromptId, expectedAgPromptId],
  );

  // I. Verify OpenCode server's native idempotency on `id` AND 409 conflict on cross-session reuse
  // via a fresh state directory simulating an uncached retry from the same Codex sender.
  const freshStateDir = path.join(h.root, 'state-native-idempotency');
  fs.mkdirSync(freshStateDir, { recursive: true, mode: 0o700 });
  const codexFreshMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h, {
      MULTI_AGENT_BRIDGE_STATE_DIR: freshStateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: emptyRegistryDir,
      CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
      CODEX_THREAD_ID: codex.threadId,
      XDG_STATE_HOME: xdgStateHome,
    }),
    clientInfo: { name: 'codex-desktop', version: '1.0.0' },
  });
  const nativeReplay = await codexFreshMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId,
      message: 'Hello OpenCode from Codex!',
      message_id: 'shared-1',
    },
    _meta: codexMeta,
  });
  assert.equal(nativeReplay.result.isError, undefined, JSON.stringify(nativeReplay.result));
  assert.equal(nativeReplay.result.structuredContent.delivery.status, 'submitted');
  assert.equal(ocServer.queuedBySession.get(rootSesId).length, 3, 'native OpenCode idempotency must not duplicate queued prompt');

  // Seed another message_id on rootSesId via codexMcp, then reuse that exact message_id on rootSesId2 from freshStateDir -> 409 -> id_conflict!
  const seedFor409 = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId,
      message: 'Original on root 1',
      message_id: 'cross-session-409',
    },
    _meta: codexMeta,
  });
  assert.equal(seedFor409.result.isError, undefined, JSON.stringify(seedFor409.result));
  const conflict409 = await codexFreshMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: rootSesId2,
      message: 'Colliding reuse on root 2',
      message_id: 'cross-session-409',
    },
    _meta: codexMeta,
  });
  assert.equal(conflict409.result.isError, true);
  assert.equal(conflict409.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'id_conflict');
  assert.equal(conflict409.result._meta['multi-agent-bridge/outcome'].outcome.delivered, false);
  assert.equal(ocServer.queuedBySession.get(rootSesId2) ?? undefined, undefined);

  const exitCodes = await Promise.all([
    codexFreshMcp.close(),
    codexMcp.close(),
    claudeMcp.close(),
    agMcp.close(),
    opencodeMcp.close(),
  ]);
  assert.deepEqual(exitCodes, [0, 0, 0, 0, 0]);
});

test('Scenario 3: Subagent and archived fail-closed enforcement for both OpenCode caller and OpenCode targets', async t => {
  const h = await createScenarioHarness(t);
  const xdgStateHome = path.join(h.root, 'xdg-state');
  const rootSesId = 'ses_s3_root';
  const childSesId = 'ses_s3_subagent';
  const archivedSesId = 'ses_s3_archived';
  const now = Date.now();

  const ocServer = await startMockOpenCodeServer(h, {
    sessions: new Map([
      [rootSesId, { id: rootSesId, title: 'Root OpenCode', location: { directory: h.cwd }, time: { updated: now } }],
      [childSesId, { id: childSesId, parentID: rootSesId, title: 'Subagent OpenCode', time: { updated: now } }],
      [archivedSesId, { id: archivedSesId, title: 'Archived OpenCode', time: { updated: now, archived: now - 1_000 } }],
    ]),
  });
  writeServiceRegistration(xdgStateHome, {
    url: ocServer.url,
    pid: ocServer.pid,
    version: ocServer.version,
    password: ocServer.password,
  });

  const claude = await setupClaudeRegistry(h, { name: 'Claude Peer S3' });

  const [opencodeMcp, claudeMcp] = await Promise.all([
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'opencode', version: '2.5.0' },
    }),
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'claude-code', version: '2.1.335' },
    }),
  ]);

  // 1. Subagent caller -> access_denied across send, list_deliveries, list_conversations, and bridge_doctor (zero delivery!)
  const subSend = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'claude', target_id: claude.sessionId, message: 'Blocked subagent send', message_id: 's3-sub-blocked' },
    _meta: { [OPENCODE_META_KEY]: childSesId },
  });
  assert.equal(subSend.result.isError, true);
  assert.equal(subSend.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
  assert.equal(claude.userFrames().length, 0, 'subagent send must deliver zero frames to Claude');

  const subDeliveries = await opencodeMcp.request('tools/call', {
    name: 'list_deliveries',
    arguments: {},
    _meta: { [OPENCODE_META_KEY]: childSesId },
  });
  assert.equal(subDeliveries.result.isError, true);
  assert.equal(subDeliveries.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');

  const subList = await opencodeMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'claude' },
    _meta: { [OPENCODE_META_KEY]: childSesId },
  });
  assert.equal(subList.result.isError, true);
  assert.equal(subList.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');

  const subDoctor = await opencodeMcp.request('tools/call', {
    name: 'bridge_doctor',
    arguments: {},
    _meta: { [OPENCODE_META_KEY]: childSesId },
  });
  assert.equal(subDoctor.result.isError, undefined);
  assert.equal(subDoctor.result.structuredContent.ready, false);
  assert.equal(subDoctor.result.structuredContent.checks.find(c => c.name === 'caller')?.status, 'fail');
  assert.equal(subDoctor.result.structuredContent.issues.find(i => i.check === 'caller')?.reason, 'access_denied');

  // 2. Archived OpenCode caller -> refused with caller_invalid, zero delivery!
  const archCallerSend = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'claude', target_id: claude.sessionId, message: 'Blocked archived caller', message_id: 's3-arch-caller' },
    _meta: { [OPENCODE_META_KEY]: archivedSesId },
  });
  assert.equal(archCallerSend.result.isError, true);
  assert.equal(archCallerSend.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'caller_invalid');
  assert.equal(claude.userFrames().length, 0);

  // 3. Peer MCP attempting send to subagent, archived, or nonexistent OpenCode target -> target_unavailable, ZERO POST /prompt!
  for (const [label, targetId] of [
    ['subagent', childSesId],
    ['archived', archivedSesId],
    ['missing', 'ses_s3_nonexistent_404'],
  ]) {
    const res = await claudeMcp.request('tools/call', {
      name: 'send',
      arguments: { app: 'opencode', target_id: targetId, message: `Should fail (${label})`, message_id: `s3-target-${label}` },
    });
    assert.equal(res.result.isError, true, `expected ${label} target to fail`);
    assert.equal(res.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'target_unavailable', label);
    assert.equal(res.result._meta['multi-agent-bridge/outcome'].outcome.delivered, false, label);
  }
  assert.equal(ocServer.postAttempts.length, 0, 'rejected subagent/archived/404 targets must never fire POST /prompt');

  // 4. Same-app refusal (opencode -> opencode -> wrong_tool, ZERO POST /prompt!)
  const selfSend = await opencodeMcp.request('tools/call', {
    name: 'send',
    arguments: { app: 'opencode', target_id: rootSesId, message: 'Self send refused', message_id: 's3-self' },
    _meta: { [OPENCODE_META_KEY]: rootSesId },
  });
  assert.equal(selfSend.result.isError, true);
  assert.equal(selfSend.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'wrong_tool');
  assert.equal(ocServer.postAttempts.length, 0);

  assert.deepEqual(await Promise.all([claudeMcp.close(), opencodeMcp.close()]), [0, 0]);
});

test('Scenario 4: Protocol incompatibility (v1 404), HTTP_PROXY bypass, and stalled HTTP body cancellation over real subprocesses', async t => {
  const h = await createScenarioHarness(t);
  const claude = await setupClaudeRegistry(h, { name: 'Claude Peer S4' });

  // 1. OpenCode v1 server (404 on /api/info) -> protocol_incompatible cleanly with zero password leakage
  const v1Password = 'SUPER_SECRET_V1_PASS_88421';
  const v1Server = await startMockOpenCodeServer(h, { v1Mode: true, password: v1Password });
  const xdgV1 = path.join(h.root, 'xdg-v1');
  writeServiceRegistration(xdgV1, {
    url: v1Server.url,
    pid: v1Server.pid,
    version: '1.9.0',
    password: v1Password,
  });

  const emptyRegV1 = path.join(h.root, 'empty-reg-v1');
  fs.mkdirSync(emptyRegV1, { recursive: true });
  const [v1PeerMcp, v1OcMcp] = await Promise.all([
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
        XDG_STATE_HOME: xdgV1,
      }),
      clientInfo: { name: 'claude-code', version: '2.1.335' },
    }),
    spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: emptyRegV1,
        XDG_STATE_HOME: xdgV1,
      }),
      clientInfo: { name: 'opencode', version: '1.9.0' },
    }),
  ]);
  const [v1List, v1Doctor] = await Promise.all([
    v1PeerMcp.request('tools/call', {
      name: 'list_conversations',
      arguments: { app: 'opencode' },
    }),
    v1OcMcp.request('tools/call', {
      name: 'bridge_doctor',
      arguments: {},
      _meta: { [OPENCODE_META_KEY]: 'ses_s4_v1_caller' },
    }),
  ]);
  assert.equal(v1List.result.isError, true);
  assert.equal(v1List.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'protocol_incompatible');
  assert.equal(JSON.stringify(v1List).includes(v1Password), false, 'v1 list error must never leak password');
  assert.doesNotMatch(JSON.stringify(v1List), /Basic /);

  assert.equal(v1Doctor.result.isError, undefined);
  assert.equal(v1Doctor.result.structuredContent.application, 'opencode');
  assert.equal(v1Doctor.result.structuredContent.ready, false);
  assert.equal(v1Doctor.result.structuredContent.checks.find(c => c.name === 'opencode_service')?.status, 'fail');
  assert.equal(v1Doctor.result.structuredContent.diagnosis?.reason, 'protocol_incompatible');
  assert.equal(JSON.stringify(v1Doctor).includes(v1Password), false, 'v1 bridge_doctor must never leak password');
  assert.doesNotMatch(JSON.stringify(v1Doctor), /Basic /);
  assert.deepEqual(await Promise.all([v1OcMcp.close(), v1PeerMcp.close()]), [0, 0]);

  // 2. Proxy bypass: NODE_USE_ENV_PROXY=1 + HTTP_PROXY pointing to trap proxy never intercepts loopback OpenCode traffic
  let trapHits = 0;
  const trapSockets = new Set();
  const trapProxy = http.createServer((_req, res) => {
    trapHits++;
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Trap proxy must not be contacted');
  });
  trapProxy.on('connection', socket => {
    trapSockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => trapSockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    trapProxy.once('error', reject);
    trapProxy.listen(0, '127.0.0.1', () => { trapProxy.off('error', reject); resolve(); });
  });
  h.registerCleanup(async () => {
    for (const s of trapSockets) s.destroy();
    if (trapProxy.listening) await new Promise(resolve => trapProxy.close(resolve));
  });
  const trapProxyUrl = `http://127.0.0.1:${trapProxy.address().port}`;

  const liveSesId = 'ses_s4_live_direct';
  const liveServer = await startMockOpenCodeServer(h, {
    sessions: new Map([
      [liveSesId, { id: liveSesId, title: 'Direct Loopback Session', location: { directory: h.cwd }, time: { updated: Date.now() } }],
    ]),
  });
  const xdgLive = path.join(h.root, 'xdg-live');
  writeServiceRegistration(xdgLive, {
    url: liveServer.url,
    pid: liveServer.pid,
    version: liveServer.version,
    password: liveServer.password,
  });

  const proxiedMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
      XDG_STATE_HOME: xdgLive,
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: trapProxyUrl,
      http_proxy: trapProxyUrl,
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });
  const directList = await proxiedMcp.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'opencode' },
  });
  assert.equal(directList.result.isError, undefined, JSON.stringify(directList.result));
  assert.deepEqual(directList.result.structuredContent.conversations.map(c => c.id), [liveSesId]);
  assert.equal(trapHits, 0, 'loopback OpenCode requests must bypass HTTP_PROXY / NODE_USE_ENV_PROXY');
  assert.equal(await proxiedMcp.close(), 0);

  // 3. Stalled HTTP response body + MCP notifications/cancelled terminates promptly without hanging (both GET list & POST prompt)
  let resolveListArrived;
  let resolveListSocketClosed;
  const listArrived = new Promise(resolve => { resolveListArrived = resolve; });
  const listSocketClosed = new Promise(resolve => { resolveListSocketClosed = resolve; });

  let resolvePromptArrived;
  let resolvePromptSocketClosed;
  const promptArrived = new Promise(resolve => { resolvePromptArrived = resolve; });
  const promptSocketClosed = new Promise(resolve => { resolvePromptSocketClosed = resolve; });

  const stallSesId = 'ses_s4_stall_target';
  const stallServer = await startMockOpenCodeServer(h, {
    sessions: new Map([
      [stallSesId, { id: stallSesId, title: 'Stall Target', location: { directory: h.cwd }, time: { updated: Date.now() } }],
    ]),
    stallList: true,
    onStallList(req) {
      req.socket.once('close', () => resolveListSocketClosed());
      resolveListArrived();
    },
    stallPrompt: true,
    onStallPrompt(req) {
      req.socket.once('close', () => resolvePromptSocketClosed());
      resolvePromptArrived();
    },
  });
  const xdgStall = path.join(h.root, 'xdg-stall');
  writeServiceRegistration(xdgStall, {
    url: stallServer.url,
    pid: stallServer.pid,
    version: stallServer.version,
    password: stallServer.password,
  });

  const stallMcp = await spawnMcpClient(h, {
    env: cleanBaseEnv(h, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CLAUDE_CODE_MESSAGING_SOCKET: claude.claudePipe.pipePath,
      XDG_STATE_HOME: xdgStall,
    }),
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  // (a) Cancel stalled GET /api/session body via notifications/cancelled
  const stalledListReq = stallMcp.startRequest('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'opencode' },
  });
  await raceWithTimeout(listArrived, 5_000, () => { throw new Error('Stalled /api/session request never reached server'); });
  const listCancelStart = Date.now();
  stalledListReq.cancel('cancel stalled list');
  await raceWithTimeout(listSocketClosed, 3_000, () => { throw new Error('Stalled /api/session socket did not close promptly after notifications/cancelled'); });
  assert.ok(Date.now() - listCancelStart < 3_000);

  const pingAfterListCancel = await stallMcp.request('ping', {}, { timeoutMs: 3_000 });
  assert.deepEqual(pingAfterListCancel.result, {});

  // (b) Cancel stalled POST /api/session/:id/prompt body via notifications/cancelled -> socket closes promptly & delivery settles as uncertain!
  const stalledSendReq = stallMcp.startRequest('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: stallSesId,
      message: 'Stalled prompt body test',
      message_id: 's4-stalled-prompt',
    },
  });
  await raceWithTimeout(promptArrived, 10_000, () => { throw new Error('Stalled POST /prompt never reached server'); });
  const promptCancelStart = Date.now();
  stalledSendReq.cancel('cancel stalled prompt');
  await raceWithTimeout(promptSocketClosed, 3_000, () => { throw new Error('Stalled POST /prompt socket did not close promptly after notifications/cancelled'); });
  assert.ok(Date.now() - promptCancelStart < 3_000);

  const pingAfterPromptCancel = await stallMcp.request('ping', {}, { timeoutMs: 3_000 });
  assert.deepEqual(pingAfterPromptCancel.result, {});

  // Wait briefly for post-abort settlement to record 'uncertain' in Claude's outgoing ledger
  await waitFor(async () => {
    const deliv = await stallMcp.request('tools/call', { name: 'list_deliveries', arguments: { message_id: 's4-stalled-prompt' } });
    return deliv.result?.structuredContent?.deliveries?.[0]?.status === 'uncertain';
  }, { timeoutMs: 5_000, label: 'uncertain settlement after cancelled stalled POST /prompt' });

  assert.deepEqual(stallMcp.getUnexpectedReplies(), [], 'cancelled requests must not emit late JSON-RPC responses');
  const closeStart = Date.now();
  assert.equal(await stallMcp.close(), 0);
  assert.ok(Date.now() - closeStart < 3_000, 'MCP child must exit promptly after cancelling stalled HTTP bodies');
});

test('Scenario 5: Unified Codex Desktop bridge_panel end-to-end over real scripts/mcp.mjs (cursor pagination, panel_send, panel_history, manual ledger)', async t => {
  const h = await createScenarioHarness(t);
  const xdgStateHome = path.join(h.root, 'xdg-state');
  const now = Date.now();

  const sesP1A = 'ses_s5_p1_running';
  const sesP1B = 'ses_s5_p1_idle';
  const sesP2C = 'ses_s5_p2_target';
  const sesHiddenChild = 'ses_s5_hidden_child';
  const sesHiddenArch = 'ses_s5_hidden_arch';

  const ocServer = await startMockOpenCodeServer(h, {
    maxPageSize: 2,
    sessions: new Map([
      [sesP1A, { id: sesP1A, title: 'OpenCode Page 1 Running', location: { directory: h.cwd }, projectID: 'proj-p1', time: { updated: now } }],
      [sesP1B, { id: sesP1B, title: 'OpenCode Page 1 Idle', location: { directory: h.cwd }, projectID: 'proj-p1', time: { updated: now - 10_000 } }],
      [sesP2C, { id: sesP2C, title: 'OpenCode Page 2 Target', location: { directory: h.cwd }, projectID: 'proj-p2', time: { updated: now - 20_000 } }],
      [sesHiddenChild, { id: sesHiddenChild, parentID: sesP1A, title: 'Hidden Child', time: { updated: now } }],
      [sesHiddenArch, { id: sesHiddenArch, title: 'Hidden Archived', time: { updated: now, archived: now - 500 } }],
    ]),
    active: { [sesP1A]: { type: 'running' } },
  });
  writeServiceRegistration(xdgStateHome, {
    url: ocServer.url,
    pid: ocServer.pid,
    version: ocServer.version,
    password: ocServer.password,
  });

  const claude = await setupClaudeRegistry(h, { name: 'Claude Peer S5' });
  const codex = await setupCodexDesktopPipe(h, { threadId: 'codex-s5-panel-owner', title: 'Codex Panel Owner' });
  const codexMeta = { 'openai/threadId': codex.threadId };

  const codexMcp = await spawnMcpClient(h, {
    parentProxy: true,
    env: cleanBaseEnv(h, {
      MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
      CODEX_THREAD_ID: codex.threadId,
      XDG_STATE_HOME: xdgStateHome,
    }),
    clientInfo: { name: 'codex-desktop', version: '1.0.0' },
  });

  // Seed one automatic Codex -> OpenCode message on the page-2 session so last_contact_at & panel_history join both auto + manual!
  const seedAuto = await codexMcp.request('tools/call', {
    name: 'send',
    arguments: {
      app: 'opencode',
      target_id: sesP2C,
      message: 'Earlier automated Codex message to page-2 OpenCode session',
      message_id: 's5-auto-codex-oc',
    },
    _meta: codexMeta,
  });
  assert.equal(seedAuto.result.isError, undefined, JSON.stringify(seedAuto.result));
  assert.equal(seedAuto.result.structuredContent.delivery.accepted_into_queue, true);

  // On Windows, also send an OpenCode -> Codex reply so panel_history exercises full two-way join across both ledgers.
  if (process.platform === 'win32') {
    const ocMcp = await spawnMcpClient(h, {
      env: cleanBaseEnv(h, {
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
        MULTI_AGENT_BRIDGE_STATE_DIR: h.stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
        XDG_STATE_HOME: xdgStateHome,
      }),
      clientInfo: { name: 'opencode', version: '2.5.0' },
    });
    const ocReply = await ocMcp.request('tools/call', {
      name: 'send',
      arguments: {
        app: 'codex',
        target_id: codex.threadId,
        message: 'Reply from page-2 OpenCode session back to Codex',
        message_id: 's5-oc-to-codex',
      },
      _meta: { [OPENCODE_META_KEY]: sesP2C },
    });
    assert.equal(ocReply.result.isError, undefined, JSON.stringify(ocReply.result));
    assert.equal(await ocMcp.close(), 0);
  }

  // 1. bridge_panel page 1: verifies OpenCode provider metadata (accent #10B981, paginates_live: true) & page 1 sessions
  const panelP1 = await codexMcp.request('tools/call', {
    name: 'bridge_panel',
    arguments: {},
    _meta: codexMeta,
  });
  assert.equal(panelP1.result.isError, undefined, JSON.stringify(panelP1.result));
  const p1Visible = panelP1.result.structuredContent;
  const p1Catalog = panelP1.result._meta?.['multi-agent-bridge/catalog'];
  assert.ok(p1Catalog, 'bridge_panel must return _meta["multi-agent-bridge/catalog"]');
  assert.equal(p1Visible.application, 'codex');
  assert.equal(p1Visible.owner_thread_id, codex.threadId);
  assert.deepEqual(p1Visible.warnings, []);

  const ocProviderPublic = p1Visible.providers.find(p => p.id === 'opencode');
  assert.ok(ocProviderPublic);
  assert.equal(ocProviderPublic.accent, '#10B981');
  assert.equal(ocProviderPublic.paginates_live, true);
  assert.equal(ocProviderPublic.direction, 'to_opencode');

  const ocProviderCatalog = p1Catalog.providers.find(p => p.id === 'opencode');
  assert.equal(ocProviderCatalog?.accent, '#10B981');
  assert.equal(ocProviderCatalog?.paginates_live, true);

  const p1OcSessions = p1Visible.sessions.filter(s => s.app === 'opencode');
  assert.deepEqual(p1OcSessions.map(s => [s.session_id, s.status, s.live]), [
    [sesP1A, 'running', true],
    [sesP1B, 'idle', true],
  ]);
  assert.equal(p1Visible.sessions.some(s => s.app === 'claude' && s.session_id === claude.sessionId && s.live), true);
  assert.equal(p1Catalog.sessions.some(s => s.session_id === sesHiddenChild || s.session_id === sesHiddenArch), false);
  assert.equal(typeof p1Catalog.next_cursor, 'string');
  assert.ok(p1Catalog.next_cursor.length > 0);

  // 2. bridge_panel page 2: follows cursor to live OpenCode page-2 session with preserved last_contact_at
  const panelP2 = await codexMcp.request('tools/call', {
    name: 'bridge_panel',
    arguments: { cursor: p1Catalog.next_cursor },
    _meta: codexMeta,
  });
  assert.equal(panelP2.result.isError, undefined, JSON.stringify(panelP2.result));
  const p2Visible = panelP2.result.structuredContent;
  const p2Catalog = panelP2.result._meta?.['multi-agent-bridge/catalog'];
  assert.deepEqual(p2Visible.warnings, []);
  assert.equal(p2Catalog.next_cursor, null);
  const p2OcRow = p2Catalog.sessions.find(s => s.app === 'opencode' && s.session_id === sesP2C);
  assert.ok(p2OcRow, 'page 2 must include live OpenCode session sesP2C');
  assert.equal(p2OcRow.live, true);
  assert.equal(p2OcRow.project_id, 'proj-p2');
  assert.ok(typeof p2OcRow.last_contact_at === 'number' && p2OcRow.last_contact_at > 0, 'page-2 OpenCode session must preserve last_contact_at');

  // 3. panel_send({ app: 'opencode', ... }) -> real queued OpenCode delivery, Codex notice, and manual/<owner>/opencode/state.json persistence!
  const noticesBefore = codex.receivedPrompts.length;
  const manualSend = await codexMcp.request('tools/call', {
    name: 'panel_send',
    arguments: {
      app: 'opencode',
      session_id: sesP2C,
      message: 'Manual panel message to page-2 OpenCode',
      message_id: 's5-manual-oc-1',
    },
    _meta: codexMeta,
  });
  assert.equal(manualSend.result.isError, undefined, JSON.stringify(manualSend.result));
  const ms = manualSend.result.structuredContent;
  assert.equal(ms.delivery.status, 'submitted');
  assert.deepEqual(ms.delivery.to, { app: 'opencode', id: sesP2C });
  assert.equal(ms.delivery.accepted_into_queue, true);
  assert.equal(ms.manual, true);
  assert.equal(ms.notice_status, 'submitted');

  // Verify real queued prompt landed in loopback OpenCode server
  const queuedOnP2 = ocServer.queuedBySession.get(sesP2C);
  assert.equal(queuedOnP2.length, 2);
  const manualPrompt = queuedOnP2[1];
  assert.equal(manualPrompt.id, deterministicPromptId('s5-manual-oc-1', { fromKind: 'codex', fromId: codex.threadId }));
  assert.equal(manualPrompt.delivery, 'queue');
  assert.equal(manualPrompt.resume, true);
  assert.equal(manualPrompt.metadata.bridge_manual, true);
  assert.match(manualPrompt.text, /manual="true"/);
  assert.ok(manualPrompt.text.includes('Manual panel message to page-2 OpenCode'));

  // Verify Codex Desktop owner notice arrived
  assert.equal(codex.receivedPrompts.length, noticesBefore + 1);
  assert.match(
    codex.receivedPrompts.at(-1).prompt,
    new RegExp(`^\\[User sent to OpenCode session "${sesP2C}"; bridge message "s5-manual-oc-1"; context only\\]`),
  );

  // Verify on-disk manual/<owner>/opencode/state.json persistence & isolation from Claude manual partition
  const ownerKey = sha256(codex.threadId);
  const ocManualStateFile = path.join(h.stateDir, 'manual', ownerKey, 'opencode', 'state.json');
  const claudeManualStateFile = path.join(h.stateDir, 'manual', ownerKey, 'state.json');
  assert.equal(fs.existsSync(ocManualStateFile), true, 'manual/<owner>/opencode/state.json must be persisted');
  assert.equal(fs.existsSync(claudeManualStateFile), false, 'Claude manual partition must stay untouched');
  const ocManualDoc = JSON.parse(fs.readFileSync(ocManualStateFile, 'utf8'));
  assert.equal(ocManualDoc.app, 'opencode');
  const expectedRecordKey = sha256(JSON.stringify(['opencode', sesP2C, 's5-manual-oc-1']));
  assert.equal(ocManualDoc.records[expectedRecordKey]?.send_status, 'submitted');
  assert.equal(ocManualDoc.records[expectedRecordKey]?.notice_status, 'submitted');
  assert.equal(ocManualDoc.records[expectedRecordKey]?.manual, true);

  // 4. panel_history({ app: 'opencode', ... }) joins automated + manual (+ Windows inbound reply) with zero warnings!
  const histReply = await codexMcp.request('tools/call', {
    name: 'panel_history',
    arguments: { app: 'opencode', target_id: sesP2C },
    _meta: codexMeta,
  });
  assert.equal(histReply.result.isError, undefined, JSON.stringify(histReply.result));
  const hist = histReply.result.structuredContent;
  assert.equal(hist.app, 'opencode');
  assert.equal(hist.session_id, sesP2C);
  assert.deepEqual(hist.warnings, []);
  const histSummary = hist.messages.map(m => [m.id, m.direction, m.manual === true]);
  assert.ok(histSummary.some(([id, dir, man]) => id === 's5-auto-codex-oc' && dir === 'to_opencode' && man === false));
  assert.ok(histSummary.some(([id, dir, man]) => id === 's5-manual-oc-1' && dir === 'to_opencode' && man === true));
  if (process.platform === 'win32') {
    assert.ok(histSummary.some(([id, dir]) => id === 's5-oc-to-codex' && dir === 'to_codex'));
  }

  assert.equal(await codexMcp.close(), 0);
});
