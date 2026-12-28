import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { CallDeadlineError, remainingMs, startCall } from '../lib/call-time.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { findOpenCodeBinary, resolveOpenCodeConfigDir } from '../lib/providers/opencode/binary.mjs';
import { OPENCODE_META_KEY, resolveOpenCodeCaller, STANDALONE_REPLY_HINT } from '../lib/providers/opencode/caller.mjs';
import { deterministicPromptId, listOpenCodeSessions } from '../lib/providers/opencode/client.mjs';
import { opencodeProvider } from '../lib/providers/opencode/index.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

async function startOpenCodeServer(t, { password = 'BRIDGE_OC_PW', version = '2.5.0', pid = process.pid, v1Mode = false, sessions = new Map(), active = {} } = {}) {
  const sockets = new Set();
  const prompts = [];
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }

      if (req.url === '/api/info') {
        if (v1Mode) { res.writeHead(404); res.end('Not Found'); return; }
        if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
          res.writeHead(401); res.end(); return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version, pid }));
        return;
      }
      if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
        res.writeHead(401); res.end(); return;
      }
      if (req.method === 'GET' && req.url === '/api/session/active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: active }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/session?')) {
        const list = [...sessions.values()].filter(s => !s.parentID && !s.time?.archived);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: list, cursor: { next: null } }));
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(req.url);
      if (req.method === 'POST' && promptMatch) {
        const sessionId = decodeURIComponent(promptMatch[1]);
        const found = sessions.get(sessionId);
        if (!found) { res.writeHead(404); res.end(); return; }
        if (found.time?.archived) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'session_archived' } }));
          return;
        }
        prompts.push({ sessionId, ...body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: body.id } }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/session/')) {
        const sessionId = decodeURIComponent(req.url.slice('/api/session/'.length));
        const found = sessions.get(sessionId);
        if (!found) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: found }));
        return;
      }
      res.writeHead(404); res.end();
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
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, password, version, pid, prompts, sessions };
}

async function setupClaudeFixture(t, root, cwd) {
  const registryDir = path.join(root, `claude-reg-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const sessionId = crypto.randomUUID();
  const record = {
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd,
    name: 'Claude Live',
    status: 'idle',
  };
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify(record));
  const keyHash = crypto.createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: '3'.repeat(32),
    [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
    pidDomain,
  }));
  const processProbe = async pid => (pid === process.pid ? { start: procStart } : { missing: true });
  const userFrames = () => pipe.messages.filter(m => m.message?.type === 'user');
  return { registryDir, sessionId, pipe, processProbe, userFrames };
}

async function setupCodexFixture(t, cwd, threadId = 'codex-task-1') {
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
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: threadId, kind: 'codex', hostId: 'local', title: 'Codex Task', status: 'idle', cwd }] }) }],
          },
        }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'send_message_to_thread') {
        sentPrompts.push(message.params.arguments);
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [] } }));
      }
    },
  });
  return { pipe, threadId, sentPrompts };
}

async function createInMemoryMcp(t, { env = {}, clientInfo = { name: 'opencode', version: '2.5.0' }, executor } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const hasStateDir = Object.keys(env).some(key => key.toUpperCase() === 'MULTI_AGENT_BRIDGE_STATE_DIR');
  const hasLog = Object.keys(env).some(key => key.toUpperCase() === 'MULTI_AGENT_BRIDGE_LOG');
  const serverEnv = !hasStateDir && !hasLog ? { MULTI_AGENT_BRIDGE_LOG: 'off', ...env } : env;
  const done = runMcpServer({ input, output, env: serverEnv, ...(executor ? { executor } : {}) });
  const pending = new Map();
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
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
  let idSeq = 1;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = idSeq++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout on ${method}`)); }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  t.after(async () => { input.end(); await done; });
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
  notify('notifications/initialized', {});
  return { rpc };
}

test('4-app cross-messaging: OpenCode <-> Claude, Codex, Antigravity with standalone replyHint, queued receipts, subagent & same-app refusals', async t => {
  const fixture = await nativeFixture(t);
  const claude = await setupClaudeFixture(t, fixture.root, fixture.cwd);
  const codex = await setupCodexFixture(t, fixture.cwd, 'codex-main-1');
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

  const ocSessions = new Map([
    ['ses_oc_main', { id: 'ses_oc_main', title: 'OpenCode Main', location: { directory: fixture.cwd }, projectID: 'proj-1', time: { updated: 1765274400000 } }],
    ['ses_oc_child', { id: 'ses_oc_child', parentID: 'ses_oc_main', title: 'OpenCode Subagent', time: { updated: 1765274400000 } }],
    ['ses_oc_arch', { id: 'ses_oc_arch', title: 'OpenCode Archived', time: { updated: 1765274400000, archived: 1765274500000 } }],
  ]);
  const ocServer = await startOpenCodeServer(t, { sessions: ocSessions, active: { ses_oc_main: { type: 'running' } } });
  const xdgState = path.join(fixture.root, 'xdg-state');
  fs.mkdirSync(path.join(xdgState, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(xdgState, 'opencode', 'service.json'), JSON.stringify({
    url: ocServer.url, pid: ocServer.pid, version: ocServer.version, password: ocServer.password,
  }));

  const agSent = [];
  const antigravity = {
    async list() { return { conversations: [{ conversation_id: 'ag-main-1', title: 'AG Main', status: 'idle' }], warnings: [] }; },
    async get({ conversationId }) { return { conversation_id: conversationId, title: 'AG Main', status: 'idle' }; },
    async send(payload) { agSent.push(payload); return { status: 'submitted', targetStatus: 'idle' }; },
    async probe() { return { configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'OK' }; },
  };

  const ocContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_oc_main' },
    env: { XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity,
  };
  const standaloneOcContext = {
    ...ocContext,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity,
  };
  const codexContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity,
  };
  const agContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    antigravityClient: true,
    metadata: { 'antigravity/conversationId': 'ag-main-1' },
    env: { XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity,
  };

  // 1. list_conversations({ app: 'opencode' }) returns only root non-archived sessions with running status
  const listed = await executeBridgeTool('list_conversations', { app: 'opencode' }, claudeContext);
  assert.equal(listed.app, 'opencode');
  assert.deepEqual(listed.conversations.map(c => [c.id, c.status, c.title]), [['ses_oc_main', 'running', 'OpenCode Main']]);

  // 2. OpenCode -> Claude (live + standalone replyHint)
  const ocToCl = await executeBridgeTool('send', { app: 'claude', target_id: claude.sessionId, message: 'Hello Claude from OC', message_id: 'oc-cl-1' }, ocContext);
  assert.equal(ocToCl.delivery.status, 'submitted');
  assert.deepEqual(ocToCl.delivery.from, { app: 'opencode', id: 'ses_oc_main' });
  assert.match(claude.userFrames()[0].message.message.content, /from-name="OpenCode session ses_oc_main"/);
  assert.match(claude.userFrames()[0].message.message.content, /^\[From OpenCode session "ses_oc_main"; bridge message "oc-cl-1"\]$/m);

  await executeBridgeTool('send', { app: 'claude', target_id: claude.sessionId, message: 'Hello from standalone OC', message_id: 'oc-cl-2' }, standaloneOcContext);
  assert.match(claude.userFrames()[1].message.message.content, /Return transport to the sender’s standalone OpenCode session is not verified/);

  // 3. Claude -> OpenCode (queued receipt, idempotent replay, id_conflict)
  const clToOc = await executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Hello OC from Claude', message_id: 'cl-oc-1' }, claudeContext);
  assert.equal(clToOc.delivery.status, 'submitted');
  assert.equal(clToOc.delivery.accepted_into_queue, true);
  assert.equal(clToOc.summary, 'Accepted into the recipient’s queue. No resend needed.');
  assert.equal(ocServer.prompts.length, 1);
  assert.equal(ocServer.prompts[0].id, deterministicPromptId('cl-oc-1', { fromKind: 'claude', fromId: claude.sessionId }));
  assert.equal(ocServer.prompts[0].delivery, 'queue');
  assert.equal(ocServer.prompts[0].resume, true);
  assert.match(ocServer.prompts[0].text, /<cross-session-message from-kind="claude"/);

  const clReplay = await executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Hello OC from Claude', message_id: 'cl-oc-1' }, claudeContext);
  assert.equal(clReplay.outcome.reason, 'already_submitted');
  assert.equal(ocServer.prompts.length, 1);

  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Mutated body', message_id: 'cl-oc-1' }, claudeContext),
    err => err.reason === 'id_conflict',
  );

  // 4. OpenCode -> Codex Desktop (does NOT crash on who.endpoint.entrypoint, formats header & propagates standalone replyHint)
  const ocToCodexContext = {
    ...ocContext,
    platform: 'win32',
    env: {
      MULTI_AGENT_BRIDGE_OPENCODE_URL: ocServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: ocServer.password,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  };
  const standaloneOcToCodexContext = { ...standaloneOcContext, platform: 'win32' };
  const ocToCx = await executeBridgeTool('send', { app: 'codex', target_id: codex.threadId, message: 'Hello Codex from OC', message_id: 'oc-cx-1' }, ocToCodexContext);
  assert.equal(ocToCx.delivery.status, 'submitted');
  assert.match(codex.sentPrompts[0].prompt, /^\[From OpenCode session "ses_oc_main"; bridge message "oc-cx-1"\]/);

  await executeBridgeTool('send', { app: 'codex', target_id: codex.threadId, message: 'Standalone to Codex', message_id: 'oc-cx-2' }, standaloneOcToCodexContext);
  assert.match(codex.sentPrompts[1].prompt, /Return transport to the sender’s standalone OpenCode session is not verified/);

  // 5. Codex -> OpenCode (normal + pre-delivery rejection of child/archived targets)
  const cxToOc = await executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Hello OC from Codex', message_id: 'cx-oc-1' }, codexContext);
  assert.equal(cxToOc.delivery.accepted_into_queue, true);
  assert.equal(ocServer.prompts.length, 2);

  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_child', message: 'No subagents', message_id: 'cx-oc-child' }, codexContext),
    err => err.reason === 'target_unavailable' && err.outcome?.delivered === false,
  );
  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_arch', message: 'No archived', message_id: 'cx-oc-arch' }, codexContext),
    err => err.reason === 'target_unavailable' && err.outcome?.delivered === false,
  );
  assert.equal(ocServer.prompts.length, 2, 'rejected child/archived targets must not send HTTP POST');

  // 6. OpenCode <-> Antigravity (title uses displayName & propagates standalone replyHint)
  const ocToAg = await executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-main-1', message: 'Hello AG from OC', message_id: 'oc-ag-1' }, standaloneOcContext);
  assert.equal(ocToAg.delivery.status, 'submitted');
  assert.equal(agSent[0].title, 'Bridge message from OpenCode');
  assert.match(agSent[0].text, new RegExp(STANDALONE_REPLY_HINT));

  const agToOc = await executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Hello OC from AG', message_id: 'ag-oc-1' }, agContext);
  assert.equal(agToOc.delivery.accepted_into_queue, true);
  assert.equal(ocServer.prompts.length, 3);

  // 7. Same-app rejection (opencode -> opencode -> wrong_tool) and bridge_panel rejection
  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_main', message: 'Self', message_id: 'oc-self' }, ocContext),
    err => err.reason === 'wrong_tool',
  );
  await assert.rejects(
    executeBridgeTool('bridge_panel', {}, ocContext),
    err => err.reason === 'wrong_tool',
  );

  // 8. Subagent OpenCode caller refused with access_denied across send, list_deliveries, list_conversations, and bridge_doctor
  const subagentContext = { ...ocContext, metadata: { [OPENCODE_META_KEY]: 'ses_oc_child' } };
  await assert.rejects(
    executeBridgeTool('send', { app: 'claude', target_id: claude.sessionId, message: 'Blocked' }, subagentContext),
    err => err.reason === 'access_denied',
  );
  await assert.rejects(
    executeBridgeTool('list_deliveries', {}, subagentContext),
    err => err.reason === 'access_denied',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'claude' }, subagentContext),
    err => err.reason === 'access_denied',
  );
  const subDoc = await executeBridgeTool('bridge_doctor', {}, subagentContext);
  assert.equal(subDoc.ready, false);
  assert.equal(subDoc.checks.find(c => c.name === 'caller').status, 'fail');
  assert.equal(subDoc.issues.find(i => i.check === 'caller').reason, 'access_denied');
});

test('bridge_doctor symmetric 4-app readiness, peer downgrade, isRelevant non-intrusiveness, and v1 protocol_incompatible diagnosis', async t => {
  const fixture = await nativeFixture(t);
  const claude = await setupClaudeFixture(t, fixture.root, fixture.cwd);

  // 1. Non-OpenCode user (no OpenCode env/service.json/staged runtime): ZERO opencode_* checks!
  const nonOcDoctor = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(nonOcDoctor.checks.some(c => c.name.startsWith('opencode_')), false, 'isRelevant must keep doctor quiet for non-OpenCode users');

  // 2. OpenCode caller + live OpenCode v2 + live Claude (Codex offline) -> Codex checks downgrade to warning, ready === true!
  const ocSessions = new Map([['ses_doc_1', { id: 'ses_doc_1', title: 'Doc Session', time: { updated: 1765274400000 } }]]);
  const ocServer = await startOpenCodeServer(t, { sessions: ocSessions });
  const xdgState = path.join(fixture.root, 'xdg-doc');
  fs.mkdirSync(path.join(xdgState, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(xdgState, 'opencode', 'service.json'), JSON.stringify({
    url: ocServer.url, pid: ocServer.pid, version: ocServer.version, password: ocServer.password,
  }));

  const ocDoctorReady = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_doc_1' },
    env: { XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(ocDoctorReady.application, 'opencode');
  assert.equal(ocDoctorReady.ready, true, JSON.stringify(ocDoctorReady));
  assert.equal(ocDoctorReady.checks.find(c => c.name === 'opencode_service').status, 'pass');
  assert.equal(ocDoctorReady.checks.every(c => c.status !== 'fail'), true);
  assert.doesNotMatch(JSON.stringify(ocDoctorReady), new RegExp(ocServer.password));

  // 3. Claude caller + live OpenCode v2 (Codex offline) -> Codex checks downgrade to warning, ready === true!
  const clDoctorViaOc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(clDoctorViaOc.application, 'claude');
  assert.equal(clDoctorViaOc.ready, true, JSON.stringify(clDoctorViaOc));

  // 4. OpenCode caller on OpenCode v1 server (404 on /api/info) -> opencode_service fail (protocol_incompatible), ready: false!
  const v1Server = await startOpenCodeServer(t, { v1Mode: true });
  const v1Doctor = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_doc_1' },
    env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: v1Server.url, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(v1Doctor.application, 'opencode');
  assert.equal(v1Doctor.ready, false);
  assert.equal(v1Doctor.checks.find(c => c.name === 'opencode_service').status, 'fail');
  assert.equal(v1Doctor.diagnosis?.reason, 'protocol_incompatible');
  assert.match(v1Doctor.diagnosis?.next_action ?? '', /OpenCode v2/);

  // 5. OpenCode caller in --standalone mode -> ready: false (own return route unverified)
  const standaloneDoc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_doc_1' },
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(standaloneDoc.application, 'opencode');
  assert.equal(standaloneDoc.ready, false);
  assert.equal(standaloneDoc.checks.find(c => c.name === 'opencode_service').status, 'fail');
  assert.equal(standaloneDoc.diagnosis?.reason, 'route_unavailable');
});

test('MCP server detects clientInfo.name === "opencode", refuses claude_mod_inbox, and emits opencode reloadAdvice', async t => {
  const fixture = await nativeFixture(t);
  const installRoot = path.join(fixture.root, 'install-stage');
  fs.mkdirSync(path.join(installRoot, 'config'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'config', 'plugin-source.json'), JSON.stringify({ version: '99.0.0' }));

  const ocSessions = new Map([['ses_mcp_1', { id: 'ses_mcp_1', title: 'MCP OC', time: { updated: 1765274400000 } }]]);
  const ocServer = await startOpenCodeServer(t, { sessions: ocSessions });

  const mcp = await createInMemoryMcp(t, {
    clientInfo: { name: 'opencode', version: '2.5.0' },
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_INSTALL_ROOT: installRoot,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: ocServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: ocServer.password,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });

  // 1. list_deliveries works purely from clientInfo.name === 'opencode' + _meta['ai.opencode/sessionID']
  const del = await mcp.rpc('tools/call', {
    name: 'list_deliveries',
    arguments: {},
    _meta: { [OPENCODE_META_KEY]: 'ses_mcp_1' },
  });
  assert.equal(del.result.isError, undefined, JSON.stringify(del));
  assert.equal(del.result.structuredContent.application, 'opencode');
  assert.equal(del.result.structuredContent.sender_id, 'ses_mcp_1');

  // 2. bridge_doctor emits opencode-specific reloadAdvice when installed version differs
  const doc = await mcp.rpc('tools/call', {
    name: 'bridge_doctor',
    arguments: {},
    _meta: { [OPENCODE_META_KEY]: 'ses_mcp_1' },
  });
  assert.equal(doc.result.isError, undefined);
  assert.equal(doc.result.structuredContent.client, 'opencode');
  const verCheck = doc.result.structuredContent.checks.find(c => c.name === 'plugin_version');
  assert.ok(verCheck);
  assert.match(verCheck.detail, /opencode service restart/);

  // 3. claude_mod_inbox refuses OpenCode callers (unknown tool when client is opencode, and access_denied even if claude-code client passes OpenCode metadata!)
  const modAttemptFromOc = await mcp.rpc('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'take', session_id: 's', instance: '11111111-1111-4111-8111-111111111111' },
    _meta: { [OPENCODE_META_KEY]: 'ses_mcp_1' },
  });
  assert.ok(modAttemptFromOc.error || modAttemptFromOc.result?.isError);

  const claudeMcp = await createInMemoryMcp(t, {
    clientInfo: { name: 'claude-code', version: '2.0.0' },
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  });
  const modWithOcMeta = await claudeMcp.rpc('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'take', session_id: 's', instance: '11111111-1111-4111-8111-111111111111' },
    _meta: { [OPENCODE_META_KEY]: 'ses_mcp_1' },
  });
  assert.equal(modWithOcMeta.result.isError, true);
  assert.equal(modWithOcMeta.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
});

test('security L9: OpenCode inheriting CODEX_APP_TOOLS_PIPE_PATH neither publishes a Codex host nor mislabels application="codex" nor allows Codex _meta hijacking', async t => {
  const fixture = await nativeFixture(t);
  const codex = await setupCodexFixture(t, fixture.cwd, 'inherited-codex-thread');
  const ocSessions = new Map([['ses_oc_iso', { id: 'ses_oc_iso', title: 'Isolated OC', time: { updated: 1765274400000 } }]]);
  const ocServer = await startOpenCodeServer(t, { sessions: ocSessions });

  const inheritedEnv = {
    MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
    CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath,
    CODEX_THREAD_ID: codex.threadId,
    MULTI_AGENT_BRIDGE_OPENCODE_URL: ocServer.url,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: ocServer.password,
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
  };

  // 1. MCP initialize from clientInfo.name === 'opencode' must NOT publish codex-host.json!
  const mcp = await createInMemoryMcp(t, {
    clientInfo: { name: 'opencode', version: '2.5.0' },
    env: inheritedEnv,
  });
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'codex-host.json')), false, 'OpenCode MCP init must not publish Codex host');

  // 2. bridge_doctor with missing OpenCode metadata reports application === 'opencode' (NOT 'codex')!
  const docMissingMeta = await mcp.rpc('tools/call', {
    name: 'bridge_doctor',
    arguments: {},
    _meta: {},
  });
  assert.equal(docMissingMeta.result.isError, undefined);
  assert.equal(docMissingMeta.result.structuredContent.application, 'opencode');

  // 3. Codex _meta passed by an OpenCode client CANNOT hijack caller identity to Codex!
  const spoofedDelivery = await mcp.rpc('tools/call', {
    name: 'list_deliveries',
    arguments: {},
    _meta: { 'openai/threadId': codex.threadId },
  });
  assert.equal(spoofedDelivery.result.isError, true);
  assert.equal(spoofedDelivery.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'caller_invalid');

  // 4. Direct executeBridgeTool with MULTI_AGENT_BRIDGE_CLIENT=opencode + Codex _meta also refuses Codex hijacking!
  await assert.rejects(
    executeBridgeTool('list_deliveries', {}, {
      stateDir: fixture.stateDir,
      metadata: { 'openai/threadId': codex.threadId },
      env: { ...inheritedEnv, MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
    }),
    err => err.reason === 'caller_invalid' && err.application === 'opencode',
  );
  const envDoc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    metadata: {},
    env: { ...inheritedEnv, MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
  });
  assert.equal(envDoc.application, 'opencode');
  assert.equal(fs.existsSync(path.join(fixture.stateDir, 'codex-host.json')), false);
});

test('OpenCode delivery refuses to send when the verified service changes during reservation', async () => {
  const route = { from: { kind: 'claude', id: 'sender' }, to: { kind: 'opencode', id: 'ses_main' } };
  for (const change of [{ url: 'http://127.0.0.1:4097' }, { pid: 124 }, { version: '2.6.1' }]) {
    let posts = 0;
    const opencode = {
      url: 'http://127.0.0.1:4096', pid: 123, version: '2.6.0', isAlive: () => true,
      fetch: async (url, { method, body }) => {
        if (url.endsWith('/api/info')) return Response.json({ pid: opencode.pid, version: opencode.version });
        if (method === 'POST') {
          posts++;
          return Response.json({ data: { id: JSON.parse(body).id } });
        }
        return Response.json({ data: { id: route.to.id } });
      },
    };
    await assert.rejects(opencodeProvider.deliver({
      route, messageId: 'message', message: 'test', who: route.from, config: { env: {}, opencode },
      commit(dispatch) {
        Object.assign(opencode, change);
        return dispatch();
      },
    }), error => error.reason === 'route_unverified' && error.deliveryUnknown === false);
    assert.equal(posts, 0);
  }
});

test('Wave 1C: OpenCode 429/409 busy returns retry=same_id without burning message_id, and restart ECONNREFUSED allows safe retry_failed', async t => {
  const fixture = await nativeFixture(t);
  const claude = await setupClaudeFixture(t, fixture.root, fixture.cwd);

  let mode = '429';
  let sawPrecheckGet = false;
  let server;
  const sockets = new Set();
  const receivedPrompts = [];
  const startOnPort = port => new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }), () => {
            if (mode === 'close_before_post' && sawPrecheckGet) {
              for (const s of sockets) s.destroy();
              server.close();
            }
          });
          return;
        }
        if (req.method === 'GET' && req.url === '/api/session/ses_oc_resil') {
          if (mode === 'close_before_post') sawPrecheckGet = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { id: 'ses_oc_resil', title: 'Resil', time: { updated: 1765274400000 } } }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/session/ses_oc_resil/prompt') {
          if (mode === '429') { res.writeHead(429); res.end(); return; }
          if (mode === '409_busy') {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'session_compacting', message: 'Compacting' } }));
            return;
          }
          receivedPrompts.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { id: body.id } }));
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    server.on('connection', s => {
      sockets.add(s);
      s.on('error', () => {});
      s.once('close', () => sockets.delete(s));
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
  });

  const port = await startOnPort(0);
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  });

  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    parentPid: process.pid,
    env: {
      CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: `http://127.0.0.1:${port}`,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  };

  // 1. 429 -> target_busy, delivered: false, retry: same_id
  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_resil', message: 'Busy msg', message_id: 'oc-busy-1' }, claudeContext),
    err => err.reason === 'target_busy' && err.outcome?.delivered === false && err.outcome?.retry === 'same_id',
  );

  // 2. 409 compacting -> target_busy, delivered: false, retry: same_id
  mode = '409_busy';
  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_resil', message: 'Busy msg', message_id: 'oc-busy-1', retry_failed: true }, claudeContext),
    err => err.reason === 'target_busy' && err.outcome?.delivered === false && err.outcome?.retry === 'same_id',
  );

  // 3. Server closes between /api/info and POST /prompt -> route_unavailable, NOT uncertain!
  mode = 'close_before_post';
  await assert.rejects(
    executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_resil', message: 'Busy msg', message_id: 'oc-busy-1', retry_failed: true }, claudeContext),
    err => err.reason === 'route_unavailable' && err.outcome?.delivered === false,
  );
  const deliveriesBefore = await executeBridgeTool('list_deliveries', {}, claudeContext);
  assert.equal(deliveriesBefore.deliveries.find(d => d.message_id === 'oc-busy-1')?.status, 'failed');

  // 4. Server comes back up on same port -> retry_failed with same message_id succeeds cleanly!
  mode = 'ok';
  await startOnPort(port);
  const retried = await executeBridgeTool('send', { app: 'opencode', target_id: 'ses_oc_resil', message: 'Busy msg', message_id: 'oc-busy-1', retry_failed: true }, claudeContext);
  assert.equal(retried.delivery.status, 'submitted');
  assert.equal(retried.delivery.accepted_into_queue, true);
  assert.equal(receivedPrompts.length, 1);
});

test('R2-C5#5: OpenCode doctor keeps opencode_service.detail strictly factual while diagnosis.next_action preserves repair guidance', async t => {
  const fixture = await nativeFixture(t);
  const claude = await setupClaudeFixture(t, fixture.root, fixture.cwd);

  // 1. Missing registration (standalone): strips "Start OpenCode..." from detail, keeps in diagnosis.next_action.
  const standaloneDoc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_fact_1' },
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  const standaloneCheck = standaloneDoc.checks.find(c => c.name === 'opencode_service');
  assert.equal(standaloneCheck.detail, 'No OpenCode v2 local service registration was found.');
  assert.doesNotMatch(standaloneCheck.detail, /\bStart OpenCode\b/i);
  assert.match(standaloneDoc.diagnosis?.next_action ?? '', /Start OpenCode v2/);

  // 2. v1 404 server: strips "Upgrade to..." from detail, keeps in diagnosis.next_action.
  const v1Server = await startOpenCodeServer(t, { v1Mode: true });
  const v1Doc = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    opencodeClient: true,
    metadata: { [OPENCODE_META_KEY]: 'ses_fact_1' },
    env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: v1Server.url, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  const v1Check = v1Doc.checks.find(c => c.name === 'opencode_service');
  assert.equal(v1Check.detail, 'OpenCode v1 or an incompatible server responded on this address.');
  assert.doesNotMatch(v1Check.detail, /\bUpgrade to\b/i);
  assert.match(v1Doc.diagnosis?.next_action ?? '', /Upgrade to OpenCode v2/);

  // 3. NODE_DEBUG=http: strips "disable NODE_DEBUG..." from detail, keeps in diagnosis.next_action.
  const debugRes = await opencodeProvider.doctor(
    {},
    { env: { NODE_DEBUG: 'http' }, platform: process.platform, opencode: { binaryAvailable: true } },
    { who: { kind: 'opencode', sessionId: 'ses_fact_1' } },
  );
  const debugCheck = debugRes.checks.find(c => c.name === 'opencode_service');
  assert.equal(debugCheck.detail, 'Node debug tracing can expose OpenCode credentials and message text.');
  assert.doesNotMatch(debugCheck.detail, /\b(?:disable|unset)\s+NODE_DEBUG\b/i);
  assert.match(debugRes.diagnosis?.next_action ?? '', /NODE_DEBUG/);

  // 4. Custom probe with "Unset NODE_DEBUG..." and 503 "; retry shortly." are both stripped to strictly factual details.
  const unsetRes = await opencodeProvider.doctor(
    {},
    {
      env: {},
      platform: process.platform,
      opencode: {
        binaryAvailable: true,
        probe: async () => ({
          reachable: false,
          reason: 'access_denied',
          detail: 'Node debug tracing is enabled. Unset NODE_DEBUG and NODE_DEBUG_NATIVE before retrying.',
        }),
      },
    },
    { who: { kind: 'opencode', sessionId: 'ses_fact_1' } },
  );
  assert.equal(unsetRes.checks.find(c => c.name === 'opencode_service').detail, 'Node debug tracing is enabled.');
  assert.match(unsetRes.diagnosis?.next_action ?? '', /NODE_DEBUG/);

  const startingServer = await new Promise((resolve, reject) => {
    const s = http.createServer((_req, res) => { res.writeHead(503); res.end('Starting'); });
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { s.off('error', reject); resolve(s); });
  });
  t.after(() => new Promise(resolve => startingServer.close(resolve)));
  const startingRes = await opencodeProvider.doctor(
    {},
    {
      env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: `http://127.0.0.1:${startingServer.address().port}` },
      platform: process.platform,
      opencode: { binaryAvailable: true, url: `http://127.0.0.1:${startingServer.address().port}` },
    },
    { who: { kind: 'opencode', sessionId: 'ses_fact_1' } },
  );
  const startingCheck = startingRes.checks.find(c => c.name === 'opencode_service');
  assert.equal(startingCheck.detail, 'OpenCode service is still starting.');
  assert.doesNotMatch(startingCheck.detail, /retry shortly/i);
  assert.ok(startingRes.diagnosis?.next_action);
});

test('R2-C5#6: opencodeProvider.listPanelCatalog preserves consecutive spaces in cwd', async () => {
  const spacedCwd = 'C:/work/my  spaced   repo';
  const res = await opencodeProvider.listPanelCatalog({
    config: {
      env: {},
      platform: process.platform,
      opencode: {
        async list() {
          return {
            conversations: [{
              id: 'ses_panel_space',
              title: 'Panel   Spaced\tTitle',
              location: { directory: spacedCwd },
              projectID: 'proj-panel',
              time: { updated: 1765274400000 },
            }],
            nextCursor: null,
          };
        },
      },
    },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  });
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0].cwd, spacedCwd);
  assert.equal(res.sessions[0].title, 'Panel Spaced Title');
});

test('R5-P1-2: list_conversations({ app: "opencode" }) aggregates multi-channel registrations, deduplicates, warns on damaged/failing siblings or remaining items, and leaks zero catalogPages cursors', async t => {
  const fixture = await nativeFixture(t);
  const claude = await setupClaudeFixture(t, fixture.root, fixture.cwd);

  const primarySessions = new Map([
    ['ses_ch1_a', { id: 'ses_ch1_a', title: 'Primary A', location: { directory: 'C:/work/primary' }, projectID: 'proj-1', time: { updated: 1765274400000 } }],
    ['ses_shared_dup', { id: 'ses_shared_dup', title: 'Shared From Primary', location: { directory: 'C:/work/shared' }, projectID: 'proj-s', time: { updated: 1765274300000 } }],
  ]);
  const devSessions = new Map([
    ['ses_shared_dup', { id: 'ses_shared_dup', title: 'Shared From Dev Duplicate', location: { directory: 'C:/work/shared' }, projectID: 'proj-s', time: { updated: 1765274200000 } }],
    ['ses_ch2_b', { id: 'ses_ch2_b', title: 'Dev B', location: { directory: 'C:/work/dev' }, projectID: 'proj-2', time: { updated: 1765274100000 } }],
    ['ses_ch2_c', { id: 'ses_ch2_c', title: 'Dev C', location: { directory: 'C:/work/dev2' }, projectID: 'proj-2', time: { updated: 1765274000000 } }],
  ]);

  const primaryServer = await startOpenCodeServer(t, {
    password: 'PRIMARY_SECRET_PW',
    sessions: primarySessions,
    active: { ses_ch1_a: { type: 'running' } },
  });
  const devServer = await startOpenCodeServer(t, {
    password: 'DEV_SECRET_PW',
    sessions: devSessions,
    active: { ses_ch2_b: { type: 'running' } },
  });

  const xdgState = path.join(fixture.root, 'xdg-multi');
  const ocDir = path.join(xdgState, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  fs.writeFileSync(path.join(ocDir, 'service.json'), JSON.stringify({
    url: primaryServer.url, pid: primaryServer.pid, version: primaryServer.version, password: primaryServer.password,
  }));
  fs.writeFileSync(path.join(ocDir, 'service-dev.json'), JSON.stringify({
    url: devServer.url, pid: devServer.pid, version: devServer.version, password: devServer.password,
  }));
  // Stale dead-PID sibling must NOT emit a false warning when live channels succeed.
  fs.writeFileSync(path.join(ocDir, 'service-stale.json'), JSON.stringify({
    url: 'http://127.0.0.1:1', pid: 2_147_483_644, version: '2.5.0', password: 'STALE_SECRET_PW',
  }));

  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, XDG_STATE_HOME: xdgState, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // 1. Multi-channel aggregation + deduplication (keeps primary channel's copy of ses_shared_dup) + zero warnings.
  const full = await executeBridgeTool('list_conversations', { app: 'opencode', limit: 10 }, claudeContext);
  assert.equal(full.app, 'opencode');
  assert.deepEqual(
    full.conversations.map(c => [c.id, c.title, c.status]),
    [
      ['ses_ch1_a', 'Primary A', 'running'],
      ['ses_shared_dup', 'Shared From Primary', 'idle'],
      ['ses_ch2_b', 'Dev B', 'running'],
      ['ses_ch2_c', 'Dev C', 'idle'],
    ],
  );
  assert.deepEqual(full.warnings, []);

  // 2. Limit stopping mid-channel (limit=3) warns cleanly that additional sessions may remain beyond limit.
  const cappedMid = await executeBridgeTool('list_conversations', { app: 'opencode', limit: 3 }, claudeContext);
  assert.deepEqual(cappedMid.conversations.map(c => c.id), ['ses_ch1_a', 'ses_shared_dup', 'ses_ch2_b']);
  assert.equal(cappedMid.warnings.length, 1);
  assert.match(cappedMid.warnings[0], /additional OpenCode sessions/i);

  // 3. Limit filled exactly by channel 1 (limit=2) while live channel 2 remains unqueried also warns cleanly.
  const cappedCh1 = await executeBridgeTool('list_conversations', { app: 'opencode', limit: 2 }, claudeContext);
  assert.deepEqual(cappedCh1.conversations.map(c => c.id), ['ses_ch1_a', 'ses_shared_dup']);
  assert.equal(cappedCh1.warnings.length, 1);
  assert.match(cappedCh1.warnings[0], /additional OpenCode sessions/i);

  // 4. Damaged sibling file (service-broken.json) + failing live sibling (service-error.json) warn cleanly without leaking secrets or paths!
  const failingServer = await new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
        return;
      }
      res.writeHead(500);
      res.end('internal failure');
    });
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { s.off('error', reject); resolve(s); });
  });
  t.after(() => new Promise(resolve => failingServer.close(resolve)));

  fs.writeFileSync(path.join(ocDir, 'service-broken.json'), '{not-valid-json');
  fs.writeFileSync(path.join(ocDir, 'service-error.json'), JSON.stringify({
    url: `http://127.0.0.1:${failingServer.address().port}`,
    pid: process.pid,
    version: '2.5.0',
    password: 'FAILING_SECRET_PW',
  }));
  const degraded = await executeBridgeTool('list_conversations', { app: 'opencode', limit: 10 }, claudeContext);
  assert.deepEqual(degraded.conversations.map(c => c.id), ['ses_ch1_a', 'ses_shared_dup', 'ses_ch2_b', 'ses_ch2_c']);
  assert.ok(degraded.warnings.some(w => /registration files could not be verified/i.test(w)));
  assert.ok(degraded.warnings.some(w => /service channels could not be queried/i.test(w)));
  assert.doesNotMatch(JSON.stringify(degraded), /PRIMARY_SECRET_PW|DEV_SECRET_PW|FAILING_SECRET_PW|service-broken|127\.0\.0\.1/);

  // 5. Zero catalogPages cursor leakage: acquire a real bridge_panel cursor, run opencodeProvider.list 300 times (> MAX_CATALOG_PAGES = 256),
  //    then verify the panel cursor is STILL intact and paginates channel 1 -> channel 2 cleanly!
  fs.unlinkSync(path.join(ocDir, 'service-broken.json'));
  fs.unlinkSync(path.join(ocDir, 'service-error.json'));
  const memDir = path.join(fixture.root, 'mem-oc-state');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:4201', pid: process.pid, version: '2.5.0' }));
  fs.writeFileSync(path.join(memDir, 'service-dev.json'), JSON.stringify({ url: 'http://127.0.0.1:4202', pid: process.pid, version: '2.5.0' }));
  const memOpencode = {
    stateDir: memDir,
    fetch: async url => {
      const { port, pathname, searchParams } = new URL(url);
      if (pathname === '/api/info') return Response.json({ pid: process.pid, version: '2.5.0' });
      if (pathname === '/api/session/active') return Response.json({});
      const cur = searchParams.get('cursor');
      if (port === '4201') {
        return Response.json(cur === 'c1_p2'
          ? { data: [{ id: 'ses_4201_p2', title: 'P2' }], cursor: { next: null } }
          : { data: [{ id: 'ses_4201_p1', title: 'P1' }], cursor: { next: 'c1_p2' } });
      }
      return Response.json({ data: [{ id: 'ses_4202_p1', title: 'Dev1' }], cursor: { next: null } });
    },
  };

  const panelPage1 = await opencodeProvider.listPanelCatalog({
    config: { env: {}, platform: process.platform, opencode: memOpencode },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  });
  assert.ok(panelPage1.next_cursor, 'bridge_panel must retain single-channel pagination cursor');
  assert.deepEqual(panelPage1.sessions.map(s => s.session_id), ['ses_4201_p1']);

  for (let i = 0; i < 300; i++) {
    const listed = await opencodeProvider.list({ limit: 20 }, {}, { env: {}, platform: process.platform, opencode: memOpencode });
    assert.deepEqual(listed.conversations.map(c => c.id), ['ses_4201_p1', 'ses_4202_p1']);
    assert.equal(listed.warnings.length, 1);
  }

  // If opencodeProvider.list had leaked catalogPages entries, panelPage1.next_cursor would have been evicted after 256 calls!
  const panelPage2 = await opencodeProvider.listPanelCatalog({
    config: { env: {}, platform: process.platform, opencode: memOpencode },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
    cursor: panelPage1.next_cursor,
  });
  assert.deepEqual(panelPage2.sessions.map(s => s.session_id), ['ses_4201_p2']);
  assert.ok(panelPage2.next_cursor, 'panel must advance to sibling channel after exhausting channel 1');

  const panelPage3 = await opencodeProvider.listPanelCatalog({
    config: { env: {}, platform: process.platform, opencode: memOpencode },
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
    cursor: panelPage2.next_cursor,
  });
  assert.deepEqual(panelPage3.sessions.map(s => s.session_id), ['ses_4202_p1']);
  assert.equal(panelPage3.next_cursor, null);

  // Direct listOpenCodeSessions with paginate: false never returns or leaks a cursor.
  const unpaginated = await listOpenCodeSessions({ env: {}, opencode: memOpencode, paginate: false });
  assert.equal(unpaginated.nextCursor, null);
});

test('R7#9: resolveOpenCodeConfigDir rejects unsafe XDG_CONFIG_HOME values and findOpenCodeBinary supports Windows MSIX App Execution Aliases', t => {
  // 1. Whitespace-only, control chars, UNC, and ${...} in XDG_CONFIG_HOME fall back to ~/.config/opencode.
  for (const [platform, homeEnv, expectedFallback, badValues] of [
    ['win32', { USERPROFILE: 'C:\\Users\\alice' }, 'C:\\Users\\alice\\.config\\opencode', [
      '   \t  ',
      'C:\\cfg\nline',
      'C:\\cfg\rline',
      'C:\\cfg\0null',
      '\\\\evil\\share\\cfg',
      '//evil/share/cfg',
      'C:\\Users\\${SECRET}\\cfg',
    ]],
    ['darwin', { HOME: '/Users/alice' }, '/Users/alice/.config/opencode', [
      '   \t  ',
      '/tmp/cfg\nline',
      '/tmp/cfg\rline',
      '/tmp/cfg\0null',
      '//evil/share/cfg',
      '\\\\evil\\share\\cfg',
      '/tmp/${SECRET}/cfg',
    ]],
  ]) {
    for (const bad of badValues) {
      assert.equal(
        resolveOpenCodeConfigDir({ ...homeEnv, XDG_CONFIG_HOME: bad }, { platform }),
        expectedFallback,
        `${platform}: unsafe XDG_CONFIG_HOME ${JSON.stringify(bad)} must fall back`,
      );
    }
  }
  assert.equal(
    resolveOpenCodeConfigDir({ USERPROFILE: 'C:\\Users\\alice', XDG_CONFIG_HOME: '  C:\\Users\\alice\\xdg  ' }, { platform: 'win32' }),
    'C:\\Users\\alice\\xdg\\opencode',
  );
  assert.equal(
    resolveOpenCodeConfigDir({ HOME: '/Users/alice', XDG_CONFIG_HOME: '/Users/alice/.xdg' }, { platform: 'darwin' }),
    '/Users/alice/.xdg/opencode',
  );

  // 2. Windows MSIX App Execution Alias fallback: EACCES on statSync for .exe falls back to lstatSync symlink + !isDirectory + accessSync(F_OK).
  const aliasDir = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps';
  const aliasExe = `${aliasDir}\\opencode.exe`;
  const aliasCmd = `${aliasDir}\\opencode.cmd`;
  let statMode = 'msix_alias';
  const origStat = fs.statSync;
  const origLstat = fs.lstatSync;
  const origAccess = fs.accessSync;
  const statMock = t.mock.method(fs, 'statSync', (candidate, ...rest) => {
    if (candidate === aliasExe || candidate === aliasCmd) {
      throw Object.assign(new Error('MSIX alias EACCES'), { code: 'EACCES' });
    }
    return origStat.call(fs, candidate, ...rest);
  });
  const lstatMock = t.mock.method(fs, 'lstatSync', (candidate, ...rest) => {
    if (candidate === aliasExe || candidate === aliasCmd) {
      if (statMode === 'msix_alias') return { isSymbolicLink: () => true, isDirectory: () => false };
      if (statMode === 'regular_file') return { isSymbolicLink: () => false, isDirectory: () => false };
      if (statMode === 'dir_symlink') return { isSymbolicLink: () => true, isDirectory: () => true };
    }
    return origLstat.call(fs, candidate, ...rest);
  });
  const accessMock = t.mock.method(fs, 'accessSync', (candidate, mode) => {
    if (candidate === aliasExe || candidate === aliasCmd) {
      assert.equal(mode, fs.constants.F_OK);
      if (statMode === 'access_fail') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return undefined;
    }
    return origAccess.call(fs, candidate, mode);
  });
  try {
    const winEnv = { PATH: aliasDir, USERPROFILE: '', APPDATA: '', LOCALAPPDATA: '' };
    assert.equal(findOpenCodeBinary(winEnv, { platform: 'win32' }), aliasExe);

    // Non-.exe (.cmd) must not use MSIX alias fallback.
    assert.equal(findOpenCodeBinary({ MULTI_AGENT_BRIDGE_OPENCODE_BIN: aliasCmd, PATH: '', USERPROFILE: '', APPDATA: '', LOCALAPPDATA: '' }, { platform: 'win32' }), null);

    // Regular unreadable .exe (not a symlink) must fail closed.
    statMode = 'regular_file';
    assert.equal(findOpenCodeBinary(winEnv, { platform: 'win32' }), null);

    // Directory symlink named opencode.exe must fail closed.
    statMode = 'dir_symlink';
    assert.equal(findOpenCodeBinary(winEnv, { platform: 'win32' }), null);

    // accessSync(F_OK) failure must fail closed.
    statMode = 'access_fail';
    assert.equal(findOpenCodeBinary(winEnv, { platform: 'win32' }), null);
  } finally {
    statMock.mock.restore();
    lstatMock.mock.restore();
    accessMock.mock.restore();
  }
});

test('R7#10: opencodeProvider.deliver uses normalized platform when config.platform is omitted', async () => {
  const sent = [];
  const makeOpencode = () => ({
    async get({ sessionId }) {
      return { session: { id: sessionId }, isChild: false, isArchived: false };
    },
    async send(payload) {
      sent.push(payload);
      return { status: 'queued', queue_id: payload.id, acknowledged: true };
    },
  });
  const route = { from: { kind: 'codex', id: 'cx-term-1' }, to: { kind: 'opencode', id: 'ses_plat_1' } };
  const who = { kind: 'codex', transport: 'terminal' };

  // Omitted config.platform falls back to normalized process.platform.
  await opencodeProvider.deliver({
    route,
    messageId: 'msg-plat-default',
    message: 'Platform check',
    who,
    context: {},
    config: { env: {}, opencode: makeOpencode() },
  });
  if (process.platform === 'win32') {
    assert.match(sent[0].text, /Return transport to the sender’s Codex terminal not verified\./);
  } else if (process.platform === 'darwin') {
    assert.match(sent[0].text, /Return route to the sender’s host not verified\./);
  }

  // Explicit config.platform overrides still work for both darwin and win32.
  await opencodeProvider.deliver({
    route,
    messageId: 'msg-plat-darwin',
    message: 'Darwin check',
    who,
    context: {},
    config: { env: {}, platform: 'darwin', opencode: makeOpencode() },
  });
  assert.match(sent[1].text, /Return route to the sender’s host not verified\./);

  await opencodeProvider.deliver({
    route,
    messageId: 'msg-plat-win32',
    message: 'Win32 check',
    who,
    context: {},
    config: { env: {}, platform: 'win32', opencode: makeOpencode() },
  });
  assert.match(sent[2].text, /Return transport to the sender’s Codex terminal not verified\./);
});

test('R9 [C6 P1-2]: opencodeProvider.doctor bounds probeOpenCodeService to 6s, degrades cleanly on sub-budget expiry, and propagates outer abort/deadline', async t => {
  // 1. Verify sub-budget <= 6s even under a 55s outer call deadline and degrades cleanly when sub expires.
  {
    let seenRemainingMs;
    const outer = startCall({ deadlineMs: 55_000 });
    try {
      const res = await opencodeProvider.doctor(
        { signal: outer.signal },
        {
          env: {},
          platform: process.platform,
          opencode: {
            binaryAvailable: true,
            probe: async ({ signal }) => {
              seenRemainingMs = remainingMs(signal);
              throw new CallDeadlineError(signal);
            },
          },
        },
        { who: { kind: 'claude' } },
      );
      assert.ok(seenRemainingMs > 0 && seenRemainingMs <= 6_000, `expected <=6000ms doctor budget, got ${seenRemainingMs}`);
      assert.equal(res.reachable, false);
      const check = res.checks.find(c => c.name === 'opencode_service');
      assert.equal(check.status, 'warning');
      assert.equal(check.reason, 'route_unverified');
      assert.equal(check.detail, 'OpenCode local service did not respond within the diagnostic time budget.');
      assert.equal(res.diagnosis?.reason, 'route_unverified');
    } finally {
      outer.dispose();
    }
  }

  // 2. Real stalled multi-channel HTTP probe (2 x 4s = 8s > 6s budget) aborts at ~6s and degrades cleanly while outer 30s signal stays healthy.
  {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r9-doc-'));
    if (process.platform !== 'win32') fs.chmodSync(stateDir, 0o700);
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const sockets = new Set();
    const stalledServer = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
    });
    stalledServer.on('connection', s => {
      sockets.add(s);
      s.on('error', () => {});
      s.once('close', () => sockets.delete(s));
    });
    await new Promise((resolve, reject) => {
      stalledServer.once('error', reject);
      stalledServer.listen(0, '127.0.0.1', () => { stalledServer.off('error', reject); resolve(); });
    });
    t.after(async () => {
      for (const s of sockets) s.destroy();
      if (stalledServer.listening) await new Promise(resolve => stalledServer.close(resolve));
    });
    const url = `http://127.0.0.1:${stalledServer.address().port}`;
    fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({ url, pid: process.pid, version: '2.5.0' }), { mode: 0o600 });
    fs.writeFileSync(path.join(stateDir, 'service-beta.json'), JSON.stringify({ url, pid: process.pid, version: '2.5.0' }), { mode: 0o600 });

    const outer = startCall({ deadlineMs: 30_000 });
    try {
      const t0 = Date.now();
      const res = await opencodeProvider.doctor(
        { signal: outer.signal },
        { env: {}, platform: process.platform, opencode: { stateDir, binaryAvailable: true } },
        { who: { kind: 'claude' } },
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 5_500 && elapsed < 9_000, `doctor probe must cap at ~6s (took ${elapsed}ms)`);
      assert.equal(res.reachable, false);
      const check = res.checks.find(c => c.name === 'opencode_service');
      assert.equal(check.status, 'warning');
      assert.equal(check.reason, 'route_unverified');
      assert.equal(check.detail, 'OpenCode local service did not respond within the diagnostic time budget.');
    } finally {
      outer.dispose();
    }
  }

  // 3. Outer deadline expiry and outer AbortController cancellation propagate (never swallowed as degraded warning).
  {
    const outerDeadline = startCall({ deadlineMs: 120 });
    try {
      await assert.rejects(
        opencodeProvider.doctor(
          { signal: outerDeadline.signal },
          {
            env: {},
            platform: process.platform,
            opencode: {
              binaryAvailable: true,
              probe: ({ signal }) => new Promise((_resolve, reject) => {
                const keepAlive = setTimeout(() => {}, 2_000);
                const onAbort = () => {
                  clearTimeout(keepAlive);
                  reject(signal.reason);
                };
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
              }),
            },
          },
          {},
        ),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      outerDeadline.dispose();
    }

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('outer-cancel')), 50);
    await assert.rejects(
      opencodeProvider.doctor(
        { signal: ac.signal },
        {
          env: {},
          platform: process.platform,
          opencode: {
            binaryAvailable: true,
            probe: ({ signal }) => new Promise((_resolve, reject) => {
              const keepAlive = setTimeout(() => {}, 2_000);
              const onAbort = () => {
                clearTimeout(keepAlive);
                reject(signal.reason);
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }),
          },
        },
        {},
      ),
      err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
    );
  }
});

test('R9 [C6 P1-3]: opencodeProvider.listPanelCatalog bounds disk discovery + HTTP under one shared 8s budget while propagating outer aborts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r9-panel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ocDir = path.join(root, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(ocDir, 0o700);

  // Create 12 channel files that always hit EBUSY on openSync (~1s retry each = 12s > 8s PANEL_LIST_BUDGET_MS).
  const names = ['service.json', ...Array.from({ length: 11 }, (_, i) => `service-ch${i}.json`)];
  for (const name of names) {
    fs.writeFileSync(path.join(ocDir, name), JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid }), { mode: 0o600 });
  }

  const origOpenSync = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (target, ...rest) => {
    if (typeof target === 'string' && target.startsWith(ocDir)) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return origOpenSync.call(fs, target, ...rest);
  });

  try {
    // 1. Outer deadline (150ms) propagates out of disk discovery inside listPanelCatalog.
    const tightOuter = startCall({ deadlineMs: 150 });
    try {
      await assert.rejects(
        opencodeProvider.listPanelCatalog({
          config: { env: { XDG_STATE_HOME: root }, platform: process.platform },
          exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
          signal: tightOuter.signal,
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      tightOuter.dispose();
    }

    // 2. Healthy outer 30s call caps slow disk discovery at 8s PANEL_LIST_BUDGET_MS, degrades with warning, and keeps exchange contacts.
    const healthyOuter = startCall({ deadlineMs: 30_000 });
    try {
      const t0 = Date.now();
      const res = await opencodeProvider.listPanelCatalog({
        config: { env: { XDG_STATE_HOME: root }, platform: process.platform },
        exchange: { contacts: new Map([['ses_offline_contact', 1765274400000]]), orders: new Map(), warnings: [] },
        signal: healthyOuter.signal,
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 7_500 && elapsed < 11_000, `disk discovery must be bounded by 8s panel cap (took ${elapsed}ms)`);
      assert.equal(res.next_cursor, null);
      assert.ok(res.warnings.some(w => /did not respond or verify credentials in time/i.test(w)));
      assert.deepEqual(res.sessions.map(s => [s.session_id, s.live]), [['ses_offline_contact', false]]);
    } finally {
      healthyOuter.dispose();
    }
  } finally {
    openMock.mock.restore();
  }
});

test('R10 [C6 P2-4]: whitespace-only MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE is ignored and listPanelCatalog reports NODE_DEBUG access_denied clearly', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r10-p24-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Whitespace-only MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE must NOT mark OpenCode relevant or emit spurious panel warnings.
  const whitespaceEnv = {
    XDG_STATE_HOME: path.join(root, 'empty-state'),
    XDG_CONFIG_HOME: path.join(root, 'empty-config'),
    MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: '   \t  ',
  };
  assert.equal(
    await opencodeProvider.isRelevant({ env: whitespaceEnv, platform: process.platform }),
    false,
    'whitespace-only MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE must not make OpenCode relevant',
  );
  const panelClean = await opencodeProvider.listPanelCatalog({
    config: { env: whitespaceEnv, platform: process.platform },
    exchange: { contacts: new Map([['ses_hist_1', 1765274400000]]), orders: new Map(), warnings: [] },
  });
  assert.deepEqual(panelClean.warnings, []);
  assert.deepEqual(panelClean.publicWarnings, []);
  assert.equal(panelClean.next_cursor, null);
  assert.deepEqual(panelClean.sessions.map(s => [s.session_id, s.live]), [['ses_hist_1', false]]);

  // 2. Unsafe NODE_DEBUG / NODE_DEBUG_NATIVE in listPanelCatalog surfaces explicit access_denied warning instead of generic unavailable.
  const expectedWarning = 'OpenCode requests are blocked while unsafe NODE_DEBUG or NODE_DEBUG_NATIVE tracing is active.';
  for (const debugEnv of [{ NODE_DEBUG: 'http' }, { NODE_DEBUG_NATIVE: 'http' }]) {
    const panelBlocked = await opencodeProvider.listPanelCatalog({
      config: {
        env: { ...debugEnv, MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:4096' },
        platform: process.platform,
      },
      exchange: { contacts: new Map([['ses_hist_2', 1765274500000]]), orders: new Map(), warnings: [] },
    });
    assert.deepEqual(panelBlocked.warnings, [expectedWarning]);
    assert.deepEqual(panelBlocked.publicWarnings, [expectedWarning]);
    assert.equal(panelBlocked.next_cursor, null);
    assert.deepEqual(panelBlocked.sessions.map(s => [s.session_id, s.live]), [['ses_hist_2', false]]);
  }
});

test('R13 [C6 P1-1]: resolveOpenCodeCaller, listPanelCatalog, and doctor propagate sub-ms BRIDGE_DEADLINE and avoid sub-budget wrapping when outer deadline binds', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-r13-p11-'));
  if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ocDir = path.join(root, 'opencode');
  fs.mkdirSync(ocDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(ocDir, 0o700);
  fs.writeFileSync(
    path.join(ocDir, 'service.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4398', pid: process.pid, version: '2.6.0' }),
    { mode: 0o600 },
  );

  // 1. resolveOpenCodeCaller propagates sub-ms BRIDGE_DEADLINE (0 < remainingMs < 1, !signal.aborted)
  //    instead of remapping it to caller_unverified.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    try {
      fakeNow = baseNow + 499.6;
      assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
      assert.equal(call.signal.aborted, false);
      await assert.rejects(
        resolveOpenCodeCaller({
          metadata: { [OPENCODE_META_KEY]: 'ses_caller_subms' },
          env: { XDG_STATE_HOME: root },
          signal: call.signal,
          opencodeClient: true,
          opencode: {
            stateDir: ocDir,
            fetch: async () => Response.json({ pid: process.pid, version: '2.6.0' }),
          },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. listPanelCatalog: when remainingMs <= 8000ms, passes outer signal directly (no sub-budget),
  //    propagates sub-ms BRIDGE_DEADLINE, and still degrades non-stop operational failures to warnings.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const tight = startCall({ deadlineMs: 5_000, startedAt: fakeNow });
    try {
      let receivedSignal;
      const offline = await opencodeProvider.listPanelCatalog({
        config: {
          env: {},
          platform: process.platform,
          opencode: {
            list: async ({ signal }) => {
              receivedSignal = signal;
              throw Object.assign(new Error('offline'), { reason: 'route_unavailable' });
            },
          },
        },
        exchange: { contacts: new Map([['ses_keep_1', 1765274400000]]), orders: new Map(), warnings: [] },
        signal: tight.signal,
      });
      assert.equal(receivedSignal, tight.signal, 'listPanelCatalog must pass outer signal directly when remainingMs <= 8000ms');
      assert.deepEqual(offline.warnings, ['The OpenCode local service is unavailable; live OpenCode sessions are not listed.']);
      assert.deepEqual(offline.sessions.map(s => [s.session_id, s.live]), [['ses_keep_1', false]]);

      // With 0.4ms left on tight outer signal (!aborted), listPanelCatalog must rethrow BRIDGE_DEADLINE.
      fakeNow = baseNow + 4_999.6;
      assert.ok(remainingMs(tight.signal) > 0 && remainingMs(tight.signal) < 1);
      assert.equal(tight.signal.aborted, false);
      await assert.rejects(
        opencodeProvider.listPanelCatalog({
          config: { env: {}, platform: process.platform, opencode: { stateDir: ocDir, fetch: async () => Response.json({}) } },
          exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
          signal: tight.signal,
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      tight.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. listPanelCatalog: when sub WAS created (outer > 8000ms) and BRIDGE_DEADLINE occurs once outer remainingMs < 1, rethrow.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const borderline = startCall({ deadlineMs: 8_000.4, startedAt: fakeNow });
    try {
      await assert.rejects(
        opencodeProvider.listPanelCatalog({
          config: {
            env: {},
            platform: process.platform,
            opencode: {
              list: async ({ signal }) => {
                assert.notEqual(signal, borderline.signal, 'sub-budget should be created when remainingMs > 8000ms');
                fakeNow = baseNow + 8_000.0; // outer now has 0.4ms (< 1ms) left
                throw new CallDeadlineError(signal);
              },
            },
          },
          exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
          signal: borderline.signal,
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      borderline.dispose();
      nowMock.mock.restore();
    }
  }

  // 4. doctor: when remainingMs <= 6000ms, passes outer signal directly (no sub-budget) and rethrows sub-ms BRIDGE_DEADLINE;
  //    when sub WAS created (outer > 6000ms) and outer remainingMs < 1 on BRIDGE_DEADLINE, rethrows BRIDGE_DEADLINE.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const tight = startCall({ deadlineMs: 4_000, startedAt: fakeNow });
    try {
      let receivedSignal;
      const res = await opencodeProvider.doctor(
        { signal: tight.signal },
        {
          env: {},
          platform: process.platform,
          opencode: {
            binaryAvailable: true,
            probe: async ({ signal }) => {
              receivedSignal = signal;
              return { configured: false, reachable: false, reason: 'route_unavailable', detail: 'No OpenCode service.' };
            },
          },
        },
        {},
      );
      assert.equal(receivedSignal, tight.signal, 'doctor must pass outer signal directly when remainingMs <= 6000ms');
      assert.equal(res.reachable, false);

      fakeNow = baseNow + 3_999.6;
      assert.ok(remainingMs(tight.signal) > 0 && remainingMs(tight.signal) < 1);
      assert.equal(tight.signal.aborted, false);
      await assert.rejects(
        opencodeProvider.doctor(
          { signal: tight.signal },
          { env: {}, platform: process.platform, opencode: { stateDir: ocDir, binaryAvailable: true, fetch: async () => Response.json({}) } },
          {},
        ),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      tight.dispose();
      nowMock.mock.restore();
    }
  }

  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const borderline = startCall({ deadlineMs: 6_000.4, startedAt: fakeNow });
    try {
      await assert.rejects(
        opencodeProvider.doctor(
          { signal: borderline.signal },
          {
            env: {},
            platform: process.platform,
            opencode: {
              binaryAvailable: true,
              probe: async ({ signal }) => {
                assert.notEqual(signal, borderline.signal, 'sub-budget should be created when remainingMs > 6000ms');
                fakeNow = baseNow + 6_000.0; // outer now has 0.4ms (< 1ms) left
                throw new CallDeadlineError(signal);
              },
            },
          },
          {},
        ),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      borderline.dispose();
      nowMock.mock.restore();
    }
  }
});
