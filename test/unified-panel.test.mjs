import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getBridgeConversation, listAllBridgeContacts } from '../lib/bridge-history.mjs';
import { decodePanelCursor, encodePanelCursor, executeBridgeTool, MAX_PANEL_CURSOR_LENGTH, PANEL_CATALOG, usesClaudeIdentity } from '../lib/bridge-service.mjs';
import { CallDeadlineError, startCall } from '../lib/call-time.mjs';
import { diagSpan, readDiagnosticEvents, resetDiagnosticsCache } from '../lib/diagnostics.mjs';
import { readManualRecords } from '../lib/manual-service.mjs';
import { failure } from '../lib/outcome.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { OPENCODE_META_KEY } from '../lib/providers/opencode/caller.mjs';
import { deterministicPromptId } from '../lib/providers/opencode/client.mjs';
import { createSession, finishMessage, recordMessage } from '../lib/store.mjs';
import { performance } from 'node:perf_hooks';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');

async function setupUnifiedPanelFixture(t, { withClaude = true, antigravityConversations = new Map(), opencodePages = null, opencodeSessions = new Map(), noticeFailure } = {}) {
  const fixture = await nativeFixture(t);
  const owner = `codex-owner-${crypto.randomUUID()}`;
  const claudeConfigDir = path.join(fixture.root, 'claude-config');
  const registryDir = path.join(fixture.root, 'registry');
  fs.mkdirSync(registryDir, { recursive: true });
  fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });

  const notices = [];
  const failureMode = { current: noticeFailure ?? null };
  const codexPipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: failureMode.current === 'schema' ? [] : [messageTool] } }));
        return;
      }
      if (message.method === 'tools/call' && message.params.tool === 'send_message_to_thread') {
        notices.push(message.params);
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [] } }));
      }
    },
  });

  let claudePipe = null;
  let claudeSessionId = null;
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:05 2026';
  if (withClaude) {
    claudePipe = await mockPipe(t);
    claudeSessionId = crypto.randomUUID();
    const token = crypto.randomUUID().replaceAll('-', '');
    const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
    const keyStartField = process.platform === 'win32' ? 'procStartFt' : 'procStart';
    fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
      pid: process.pid,
      sessionId: claudeSessionId,
      name: 'Claude Live Session',
      cwd: fixture.cwd,
      entrypoint: 'cli',
      procStart,
      pidDomain,
      messagingSocketPath: claudePipe.pipePath,
    }));
    const keyHash = hash(canonicalClaudeSocket(claudePipe.pipePath));
    fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
      peerToken: token,
      [keyStartField]: procStart,
      pidDomain,
    }));
  }

  const agSent = [];
  const agState = {
    conversations: new Map(antigravityConversations),
    listError: null,
    listDelayMs: 0,
    sendError: null,
  };
  const antigravity = {
    async list({ signal }) {
      if (agState.listDelayMs > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, agState.listDelayMs);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
        });
      }
      if (agState.listError) throw agState.listError;
      return {
        conversations: [...agState.conversations.values()].filter(c => !c.archived),
        warnings: [],
      };
    },
    async get({ conversationId }) {
      const found = agState.conversations.get(conversationId);
      if (!found || found.archived) {
        throw failure(`Antigravity conversation "${conversationId}" was not found or is archived.`, 'target_unavailable', { deliveryUnknown: false });
      }
      return found;
    },
    async send({ conversationId, title, text }) {
      if (agState.sendError) throw agState.sendError;
      const found = agState.conversations.get(conversationId);
      if (!found || found.archived) {
        throw failure(`Antigravity conversation "${conversationId}" was not found or is archived.`, 'target_unavailable', { deliveryUnknown: false });
      }
      agSent.push({ conversationId, title, text });
      return { status: 'submitted', targetStatus: found.status ?? 'idle' };
    },
  };

  const ocSent = [];
  const ocState = {
    sessions: new Map(opencodeSessions),
    pages: opencodePages,
    listError: null,
    sendError: null,
  };
  const opencode = opencodePages || opencodeSessions.size > 0 ? {
    async list({ cursor }) {
      if (ocState.listError) throw ocState.listError;
      if (ocState.pages) {
        const key = cursor ?? 'first';
        const page = ocState.pages.get(key);
        if (!page) throw failure('Invalid OpenCode pagination cursor.', 'invalid_argument');
        return { conversations: page.sessions, nextCursor: page.nextCursor ?? null, warnings: [] };
      }
      return {
        conversations: [...ocState.sessions.values()].filter(s => !s.archived && !s.parentID),
        nextCursor: null,
        warnings: [],
      };
    },
    async get({ sessionId }) {
      const found = ocState.sessions.get(sessionId);
      if (!found) throw failure('The selected OpenCode session was not found.', 'target_unavailable');
      return { session: found, isChild: Boolean(found.parentID), isArchived: Boolean(found.archived) };
    },
    async send({ sessionId, id, text, metadata }) {
      if (ocState.sendError) throw ocState.sendError;
      const found = ocState.sessions.get(sessionId);
      if (!found || found.archived || found.parentID) {
        throw failure('The selected OpenCode session is unavailable.', 'target_unavailable');
      }
      ocSent.push({ sessionId, id, text, metadata });
      return { status: 'queued', queue_id: id, acknowledged: true };
    },
  } : undefined;

  const context = {
    platform: 'win32', // The fixture uses a local Desktop owner pipe.
    stateDir: fixture.stateDir,
    registryDir,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: {
      CODEX_APP_TOOLS_PIPE_PATH: codexPipe.pipePath,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
    processProbe: async () => ({ start: procStart }),
    antigravity,
    ...(opencode ? { opencode } : {}),
  };

  const claudeFrames = () => (claudePipe?.messages ?? []).filter(entry => entry.message?.type === 'user');
  return { ...fixture, owner, claudeSessionId, claudePipe, claudeFrames, notices, failureMode, agState, agSent, ocState, ocSent, context };
}

test('bridge_panel returns both Claude and Antigravity sessions with provider descriptors and zero noise when Antigravity is absent', async t => {
  const agConvs = new Map([
    ['ag-live-1', { conversation_id: 'ag-live-1', title: 'AG Feature Work', status: 'idle', project_id: 'repo-alpha', updated_at: '2026-12-09T10:00:00Z' }],
    ['ag-busy-2', { conversation_id: 'ag-busy-2', title: 'AG Running Task', status: 'running', project_id: 'repo-beta', updated_at: '2026-12-09T11:00:00Z' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: true, antigravityConversations: agConvs });

  const panel = await executeBridgeTool('bridge_panel', {}, f.context);
  assert.equal(panel.owner_thread_id, f.owner);
  assert.equal(panel.application, 'codex');
  assert.equal(panel.default_app, 'claude');
  assert.deepEqual(panel.providers.map(p => [p.id, p.accent]), [
    ['claude', '#D97757'],
    ['antigravity', '#4F8EF7'],
    ['opencode', '#10B981'],
    ['dsh', '#2563EB'],
  ]);
  assert.equal(panel.providers.every(p => !('entrypoint_labels' in p) && !('reason_overrides' in p)), true, 'public providers stay compact');

  const metaCatalog = panel[PANEL_CATALOG];
  assert.equal(metaCatalog.default_app, 'claude');
  assert.equal(metaCatalog.providers.find(p => p.id === 'claude').entrypoint_labels.cli, 'Claude CLI');
  assert.ok(metaCatalog.providers.find(p => p.id === 'antigravity').reason_overrides.route_unavailable);
  assert.ok(metaCatalog.providers.find(p => p.id === 'opencode').reason_overrides.route_unavailable);
  assert.ok(metaCatalog.providers.find(p => p.id === 'opencode').reason_overrides.protocol_incompatible);
  assert.equal(metaCatalog.providers.find(p => p.id === 'dsh').display_name, 'DeepSeek Harness');

  const byKey = new Map(panel.sessions.map(s => [`${s.app}:${s.session_id}`, s]));
  assert.equal(byKey.get(`claude:${f.claudeSessionId}`)?.live, true);
  assert.equal(byKey.get('antigravity:ag-live-1')?.live, true);
  assert.equal(byKey.get('antigravity:ag-live-1')?.project_id, 'repo-alpha');
  assert.equal(byKey.get('antigravity:ag-busy-2')?.status, 'running');
  assert.equal(typeof byKey.get('antigravity:ag-busy-2')?.last_activity_at, 'number');
  assert.deepEqual(panel.warnings, []);

  // When no Antigravity host / direct env / override exists, Antigravity adds zero warnings.
  const noAgContext = { ...f.context, antigravity: undefined };
  const panelNoAg = await executeBridgeTool('bridge_panel', {}, noAgContext);
  assert.deepEqual(panelNoAg.warnings, []);
  assert.deepEqual(panelNoAg[PANEL_CATALOG].warnings, []);
  assert.equal(panelNoAg.sessions.some(s => s.app === 'claude'), true);
  assert.equal(panelNoAg.sessions.some(s => s.app === 'antigravity'), false);
});

test('bridge_panel degrades gracefully under partial availability (Antigravity down OR Claude absent)', async t => {
  const agConvs = new Map([
    ['ag-hist-1', { conversation_id: 'ag-hist-1', title: 'AG Historical', status: 'idle', updated_at: '2026-12-09T09:00:00Z' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: true, antigravityConversations: agConvs });

  // Seed one historical Codex -> Antigravity delivery in the ledger.
  const ownerLedger = createSession({ stateDir: f.stateDir, threadId: f.owner, cwd: f.cwd });
  const route = { from: { kind: 'codex', id: f.owner }, to: { kind: 'antigravity', id: 'ag-hist-1' } };
  recordMessage(ownerLedger, { id: 'seed-1', direction: 'to_antigravity', route, message: 'Prior AG contact' });
  finishMessage(ownerLedger, 'seed-1', { status: 'submitted', route });

  // (a) Antigravity host fails with private path/token in raw error -> sanitized warning, Claude still live, AG contact stays readable as live:false!
  f.agState.listError = failure('Raw secret /private/path csrf=SUPERSECRET', 'route_unavailable');
  const degraded = await executeBridgeTool('bridge_panel', {}, f.context);
  assert.equal(degraded.sessions.some(s => s.app === 'claude' && s.session_id === f.claudeSessionId && s.live), true);
  assert.equal(degraded.sessions.some(s => s.app === 'antigravity'), false, 'public sessions contain only live conversations');
  const histAg = degraded[PANEL_CATALOG].sessions.find(s => s.app === 'antigravity' && s.session_id === 'ag-hist-1');
  assert.ok(histAg, 'historical Antigravity contact remains in UI catalog');
  assert.equal(histAg.live, false);
  assert.ok(histAg.last_contact_at > 0);
  assert.equal(degraded.warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(degraded), /SUPERSECRET|\/private\/path/);

  // Claude send still works cleanly while Antigravity is down.
  const claudeSend = await executeBridgeTool('panel_send', {
    session_id: f.claudeSessionId,
    message: 'Claude still works',
    message_id: 'cl-while-ag-down',
  }, f.context);
  assert.equal(claudeSend.delivery.status, 'submitted');

  // (b) Claude has 0 live sessions -> Antigravity sessions still list and send cleanly!
  const fNoClaude = await setupUnifiedPanelFixture(t, { withClaude: false, antigravityConversations: agConvs });
  const panelAgOnly = await executeBridgeTool('bridge_panel', {}, fNoClaude.context);
  assert.equal(panelAgOnly.sessions.length, 1);
  assert.equal(panelAgOnly.sessions[0].app, 'antigravity');
  assert.equal(panelAgOnly.sessions[0].session_id, 'ag-hist-1');
  const agSend = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    target_id: 'ag-hist-1',
    message: 'AG works without Claude',
    message_id: 'ag-without-claude',
  }, fNoClaude.context);
  assert.equal(agSend.delivery.status, 'submitted');
  assert.equal(agSend.notice_status, 'submitted');
});

test('panel_history for Antigravity joins both directions, skips peer-to-peer records cleanly, supports target_id, and isolates cursors across apps', async t => {
  const sharedUuid = crypto.randomUUID();
  const f = await setupUnifiedPanelFixture(t, { withClaude: true });

  // Populate Codex owner ledger with sends to BOTH Claude and Antigravity sharing the SAME UUID!
  const ownerLedger = createSession({ stateDir: f.stateDir, threadId: f.owner, cwd: f.cwd });
  const agIncoming = createSession({ stateDir: f.stateDir, threadId: `antigravity:${sharedUuid}`, cwd: f.cwd });
  const clIncoming = createSession({ stateDir: f.stateDir, threadId: `claude:${sharedUuid}`, cwd: f.cwd });

  const toAg = { from: { kind: 'codex', id: f.owner }, to: { kind: 'antigravity', id: sharedUuid } };
  const fromAg = { from: { kind: 'antigravity', id: sharedUuid }, to: { kind: 'codex', id: f.owner } };
  const toCl = { from: { kind: 'codex', id: f.owner }, to: { kind: 'claude', id: sharedUuid } };
  const agToCl = { from: { kind: 'antigravity', id: sharedUuid }, to: { kind: 'claude', id: sharedUuid } };
  const clToAg = { from: { kind: 'claude', id: sharedUuid }, to: { kind: 'antigravity', id: sharedUuid } };

  recordMessage(ownerLedger, { id: 'msg-1', direction: 'to_antigravity', route: toAg, message: 'Codex to AG 1' });
  finishMessage(ownerLedger, 'msg-1', { status: 'submitted', route: toAg });
  recordMessage(agIncoming, { id: 'msg-2', direction: 'to_codex', route: fromAg, message: 'AG to Codex 2' });
  finishMessage(agIncoming, 'msg-2', { status: 'submitted', route: fromAg });
  // Peer-to-peer records in both peer ledgers must NOT trigger RECORD_INVALID!
  recordMessage(agIncoming, { id: 'p2p-1', direction: 'to_claude', route: agToCl, message: 'AG to Claude peer' });
  finishMessage(agIncoming, 'p2p-1', { status: 'submitted', route: agToCl });
  recordMessage(clIncoming, { id: 'p2p-2', direction: 'to_antigravity', route: clToAg, message: 'Claude to AG peer' });
  finishMessage(clIncoming, 'p2p-2', { status: 'submitted', route: clToAg });
  // Same-UUID Claude records must never bleed into Antigravity history!
  recordMessage(ownerLedger, { id: 'cl-1', direction: 'to_claude', route: toCl, message: 'Codex to Claude 1' });
  finishMessage(ownerLedger, 'cl-1', { status: 'submitted', route: toCl });
  recordMessage(ownerLedger, { id: 'cl-2', direction: 'to_claude', route: toCl, message: 'Codex to Claude 2' });
  finishMessage(ownerLedger, 'cl-2', { status: 'submitted', route: toCl });

  // Verify one-pass listAllBridgeContacts sees both apps accurately with zero warnings.
  const allContacts = await listAllBridgeContacts({ stateDir: f.stateDir, ownerThreadId: f.owner });
  assert.deepEqual(allContacts.warnings, []);
  assert.equal(allContacts.byApp.get('antigravity').contacts.has(sharedUuid), true);
  assert.equal(allContacts.byApp.get('claude').contacts.has(sharedUuid), true);

  // panel_history works with target_id and returns only Antigravity two-way messages, zero warnings.
  const agHist = await executeBridgeTool('panel_history', { app: 'antigravity', target_id: sharedUuid }, f.context);
  assert.equal(agHist.app, 'antigravity');
  assert.equal(agHist.session_id, sharedUuid);
  assert.deepEqual(agHist.warnings, []);
  assert.deepEqual(agHist.messages.map(m => [m.id, m.direction, m.message]), [
    ['msg-1', 'to_antigravity', 'Codex to AG 1'],
    ['msg-2', 'to_codex', 'AG to Codex 2'],
  ]);

  // Conflicting session_id and target_id rejects cleanly.
  await assert.rejects(
    executeBridgeTool('panel_history', { app: 'antigravity', session_id: sharedUuid, target_id: 'other-id' }, f.context),
    err => err.reason === 'invalid_argument',
  );

  // Pagination works in both civil & commit order for Antigravity, AND Claude cursor rejects on Antigravity (even with identical UUID!).
  for (const historyOrder of [undefined, 'commit']) {
    const p1 = await getBridgeConversation({ stateDir: f.stateDir, ownerThreadId: f.owner, app: 'antigravity', sessionId: sharedUuid, limit: 1, historyOrder });
    assert.equal(p1.has_more, true);
    assert.equal(p1.messages.length, 1);
    const p2 = await getBridgeConversation({ stateDir: f.stateDir, ownerThreadId: f.owner, app: 'antigravity', sessionId: sharedUuid, limit: 1, cursor: p1.next_cursor });
    assert.equal(p2.has_more, false);
    assert.deepEqual([...p2.messages, ...p1.messages].map(m => m.id).sort(), ['msg-1', 'msg-2']);

    const clPage = await getBridgeConversation({ stateDir: f.stateDir, ownerThreadId: f.owner, app: 'claude', sessionId: sharedUuid, limit: 1, historyOrder });
    assert.ok(clPage.next_cursor);
    await assert.rejects(
      getBridgeConversation({ stateDir: f.stateDir, ownerThreadId: f.owner, app: 'antigravity', sessionId: sharedUuid, cursor: clPage.next_cursor }),
      /Invalid conversation cursor/,
    );
    await assert.rejects(
      getBridgeConversation({ stateDir: f.stateDir, ownerThreadId: f.owner, app: 'claude', sessionId: sharedUuid, cursor: p1.next_cursor }),
      /Invalid conversation cursor/,
    );
  }
});

test('panel calls from a stale launcher cannot read, reserve or dispatch under a new Desktop owner', async t => {
  const peer = { app: 'antigravity', session_id: 'ag-owner' };
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, noticeFailure: 'schema',
    antigravityConversations: new Map([[peer.session_id, { conversation_id: peer.session_id, title: 'Shared peer', status: 'idle' }]]) });
  const other = 'owner-b', switched = { ...f.context, metadata: { 'x-codex-turn-metadata': { thread_id: other } } };
  const original = { ...peer, message_id: 'original' };
  const seed = await executeBridgeTool('panel_send', { ...original, message: 'Other history' }, switched);
  assert.equal(seed.notice_retryable, true);
  f.failureMode.current = null;
  const panel = await executeBridgeTool('bridge_panel', {}, f.context);
  const stale = { ...peer, expected_owner_thread_id: panel.owner_thread_id };
  const records = threadId => readManualRecords({ stateDir: f.stateDir, threadId, app: peer.app });
  const before = records(other);
  await assert.rejects(executeBridgeTool('panel_history', stale, switched), { reason: 'caller_changed' });
  await assert.rejects(executeBridgeTool('panel_send', { ...stale, message: 'Draft', message_id: 'draft' }, switched),
    { reason: 'caller_changed', outcome: { delivered: false, reason: 'caller_changed', retry: 'after_fix' } });
  await assert.rejects(executeBridgeTool('panel_retry_notice', { ...stale, message_id: original.message_id }, switched), { reason: 'caller_changed' });
  assert.deepEqual(records(other), before);
  assert.deepEqual(records(f.owner), []);
  assert.deepEqual([f.agSent.length, f.notices.length], [1, 0]);
  assert.deepEqual((await executeBridgeTool('panel_history', stale, f.context)).messages, []);
  const current = { ...original, expected_owner_thread_id: other };
  assert.equal((await executeBridgeTool('panel_retry_notice', current, switched)).notice_status, 'submitted');
  assert.equal((await executeBridgeTool('panel_send', { ...stale, message: 'Draft', message_id: 'draft' }, f.context)).delivery.from.id, f.owner);
});

test('a different primary message cannot authorize the detached manual notice', async t => {
  const peer = { app: 'antigravity', session_id: 'ag-copy' };
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, noticeFailure: 'schema',
    antigravityConversations: new Map([[peer.session_id, { conversation_id: peer.session_id, title: 'Copy', status: 'idle' }]]) });
  const original = { ...peer, message_id: 'original' };
  const seed = await executeBridgeTool('panel_send', { ...original, message: 'Original' }, f.context);
  assert.equal(seed.notice_retryable, true);
  f.failureMode.current = null;
  const file = path.join(f.stateDir, hash(f.owner), 'state.json');
  const primary = JSON.parse(fs.readFileSync(file));
  Object.values(primary.messages).find(row => row.id === original.message_id).message = 'Edited';
  fs.writeFileSync(file, JSON.stringify(primary));
  const records = () => readManualRecords({ stateDir: f.stateDir, threadId: f.owner, app: peer.app });
  const before = records();
  assert.equal(before[0].message, 'Original');
  const page = await executeBridgeTool('panel_history', peer, f.context);
  assert.equal(page.messages[0].message, 'Edited');
  assert.notEqual(page.messages[0].notice_retryable, true);
  await assert.rejects(executeBridgeTool('panel_retry_notice', original, f.context), /confirmed submitted manual message/);
  assert.deepEqual(records(), before);
  assert.deepEqual([f.agSent.length, f.notices.length], [1, 0]);
});

test('panel_send to Antigravity covers idle/running queued receipt, human framing, idempotency, retry_failed, pre-write refusal, and panel_retry_notice', async t => {
  const agConvs = new Map([
    ['ag-idle', { conversation_id: 'ag-idle', title: 'Idle AG', status: 'idle' }],
    ['ag-running', { conversation_id: 'ag-running', title: 'Running AG', status: 'running' }],
    ['ag-archived', { conversation_id: 'ag-archived', title: 'Archived AG', status: 'idle', archived: true }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, antigravityConversations: agConvs });

  // 1. Idle target: submitted, manual human framing, Codex notice names Antigravity conversation.
  const idleRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-idle',
    message: 'Manual hello to idle AG',
    message_id: 'ag-manual-idle',
  }, f.context);
  assert.equal(idleRes.delivery.status, 'submitted');
  assert.equal(idleRes.delivery.to.app, 'antigravity');
  assert.equal(idleRes.delivery.accepted_into_queue, undefined);
  assert.equal(idleRes.manual, true);
  assert.equal(idleRes.notice_status, 'submitted');
  assert.equal(f.agSent.length, 1);
  assert.equal(f.agSent[0].title, 'Manual bridge message from Codex');
  assert.match(f.agSent[0].text, /manual="true"/);
  assert.match(f.agSent[0].text, /Your user typed this in another conversation’s panel/);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].arguments.prompt, /^\[User sent to Antigravity conversation "ag-idle"; bridge message "ag-manual-idle"; context only\]/);

  // Idempotent replay neither resends to Antigravity nor posts another Codex notice.
  const idleReplay = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Manual hello to idle AG',
    message_id: 'ag-manual-idle',
  }, f.context);
  assert.equal(idleReplay.outcome.reason, 'already_submitted');
  assert.equal(f.agSent.length, 1);
  assert.equal(f.notices.length, 1);

  // 2. Running target: sets delivery.accepted_into_queue = true (and replay preserves it!).
  const runRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-running',
    message: 'Queued manual message',
    message_id: 'ag-manual-run',
  }, f.context);
  assert.equal(runRes.delivery.status, 'submitted');
  assert.equal(runRes.delivery.accepted_into_queue, true);
  const runReplay = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-running',
    message: 'Queued manual message',
    message_id: 'ag-manual-run',
  }, f.context);
  assert.equal(runReplay.delivery.accepted_into_queue, true);
  assert.equal(f.agSent.length, 2);

  // 3. Pre-write refusals (404 / archived / overlong) post zero Codex notices and never write primary ledger.
  const missingRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-missing',
    message: 'Will not send',
    message_id: 'ag-refused-404',
  }, f.context);
  assert.equal(missingRes.delivery.status, 'failed');
  assert.equal(missingRes.outcome.delivered, false);
  assert.equal(missingRes.outcome.reason, 'target_unavailable');
  assert.equal(f.notices.length, 2);

  const archivedRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-archived',
    message: 'Will not send archived',
    message_id: 'ag-refused-arch',
  }, f.context);
  assert.equal(archivedRes.delivery.status, 'failed');
  assert.equal(archivedRes.outcome.delivered, false);
  assert.equal(f.notices.length, 2);

  const overlongRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-idle',
    message: 'x'.repeat(20_000),
    message_id: 'ag-refused-overlong',
  }, { ...f.context, platform: 'win32' });
  assert.equal(overlongRes.delivery.status, 'failed');
  assert.equal(overlongRes.outcome.delivered, false);
  assert.equal(overlongRes.outcome.reason, 'queued_message_too_long');
  assert.equal(f.agSent.length, 2);
  assert.equal(f.notices.length, 2);

  // Fix missing conversation and retry with retry_failed: true using same message_id.
  f.agState.conversations.set('ag-missing', { conversation_id: 'ag-missing', title: 'Now Open', status: 'idle' });
  const retriedSend = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-missing',
    message: 'Will not send',
    message_id: 'ag-refused-404',
    retry_failed: true,
  }, f.context);
  assert.equal(retriedSend.delivery.status, 'submitted');
  assert.equal(retriedSend.notice_status, 'submitted');
  assert.equal(f.agSent.length, 3);
  assert.equal(f.notices.length, 3);

  // 4. panel_retry_notice after definitive Codex notice failure posts notice WITHOUT resending Antigravity!
  f.failureMode.current = 'schema';
  const failedNotice = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-idle',
    message: 'Notice will fail first',
    message_id: 'ag-notice-retry',
  }, f.context);
  assert.equal(failedNotice.delivery.status, 'submitted');
  assert.equal(failedNotice.notice_status, 'failed');
  assert.equal(failedNotice.notice_retryable, true);
  assert.equal(failedNotice.notice_retry_action, 'panel_retry_notice');
  assert.equal(f.agSent.length, 4);
  assert.equal(f.notices.length, 3);

  f.failureMode.current = null;
  const retriedNotice = await executeBridgeTool('panel_retry_notice', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message_id: 'ag-notice-retry',
  }, f.context);
  assert.equal(retriedNotice.delivery.status, 'submitted');
  assert.equal(retriedNotice.notice_status, 'submitted');
  assert.equal(retriedNotice.notice_retryable, false);
  assert.equal(f.agSent.length, 4, 'panel_retry_notice must never resend to Antigravity');
  assert.equal(f.notices.length, 4);
  assert.match(f.notices[3].arguments.prompt, /^\[User sent to Antigravity conversation "ag-idle"; bridge message "ag-notice-retry"; context only\]/);
});

test('manual ledger partitions isolate identical session_id UUID and message_id across Claude and Antigravity while keeping Claude v1.0.6 format intact', async t => {
  const f = await setupUnifiedPanelFixture(t, { withClaude: true });
  const sharedId = f.claudeSessionId;
  // Register an Antigravity conversation with the EXACT SAME UUID as the live Claude session!
  f.agState.conversations.set(sharedId, { conversation_id: sharedId, title: 'Same UUID AG', status: 'idle' });
  const sharedMsgId = 'shared-manual-id';

  const claudeRes = await executeBridgeTool('panel_send', {
    session_id: sharedId,
    message: 'Message intended for Claude only',
    message_id: sharedMsgId,
  }, f.context);
  const agRes = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: sharedId,
    message: 'Message intended for Antigravity only',
    message_id: sharedMsgId,
  }, f.context);

  assert.equal(claudeRes.delivery.status, 'submitted');
  assert.equal(agRes.delivery.status, 'submitted');
  assert.equal(f.claudeFrames().length, 1);
  assert.equal(f.agSent.length, 1);

  // Verify on-disk partitioning: Claude stays at manual/<ownerKey>/state.json with NO app field (v1.0.6 compatible),
  // Antigravity lives at manual/<ownerKey>/antigravity/state.json WITH app: 'antigravity'.
  const ownerKey = hash(f.owner);
  const claudeLedgerPath = path.join(f.stateDir, 'manual', ownerKey, 'state.json');
  const agLedgerPath = path.join(f.stateDir, 'manual', ownerKey, 'antigravity', 'state.json');
  const claudeLedger = JSON.parse(fs.readFileSync(claudeLedgerPath, 'utf8'));
  const agLedger = JSON.parse(fs.readFileSync(agLedgerPath, 'utf8'));

  assert.equal(Object.hasOwn(claudeLedger, 'app'), false, 'Claude manual ledger must omit app for v1.0.6 compatibility');
  assert.equal(agLedger.app, 'antigravity');
  const clKey = hash(JSON.stringify([sharedId, sharedMsgId]));
  const agKey = hash(JSON.stringify(['antigravity', sharedId, sharedMsgId]));
  assert.notEqual(clKey, agKey);
  assert.ok(claudeLedger.records[clKey]);
  assert.equal(Object.hasOwn(claudeLedger.records[clKey], 'app'), false);
  assert.ok(agLedger.records[agKey]);
  assert.equal(agLedger.records[agKey].app, 'antigravity');

  // readManualRecords isolates by app and combines on owner scan.
  const clRecords = readManualRecords({ stateDir: f.stateDir, threadId: f.owner, app: 'claude' });
  const agRecords = readManualRecords({ stateDir: f.stateDir, threadId: f.owner, app: 'antigravity' });
  const allRecords = readManualRecords({ stateDir: f.stateDir, threadId: f.owner });
  assert.deepEqual(clRecords.map(r => r.message), ['Message intended for Claude only']);
  assert.deepEqual(agRecords.map(r => r.message), ['Message intended for Antigravity only']);
  assert.equal(allRecords.length, 2);

  // panel_history returns each app's exact message without cross-contamination!
  const clHistory = await executeBridgeTool('panel_history', { session_id: sharedId }, f.context);
  const agHistory = await executeBridgeTool('panel_history', { app: 'antigravity', session_id: sharedId }, f.context);
  assert.deepEqual(clHistory.messages.map(m => [m.direction, m.message]), [['to_claude', 'Message intended for Claude only']]);
  assert.deepEqual(agHistory.messages.map(m => [m.direction, m.message]), [['to_antigravity', 'Message intended for Antigravity only']]);
});

test('bridge_panel parses numeric-string Antigravity updated_at timestamps and isolates corrupted non-Claude manual partitions', async t => {
  const numericEpochMs = 1765274400000;
  const agConvs = new Map([
    ['ag-num-ts', { conversation_id: 'ag-num-ts', title: 'Numeric Epoch Chat', status: 'idle', updated_at: String(numericEpochMs) }],
    ['ag-zero-ts', { conversation_id: 'ag-zero-ts', title: 'Zero Epoch Chat', status: 'idle', updated_at: '0' }],
    ['ag-neg-ts', { conversation_id: 'ag-neg-ts', title: 'Neg Epoch Chat', status: 'idle', updated_at: '-1' }],
    ['ag-sub-ts', { conversation_id: 'ag-sub-ts', title: 'Sub-ms Epoch Chat', status: 'idle', updated_at: '0.5' }],
    ['ag-huge-ts', { conversation_id: 'ag-huge-ts', title: 'Huge Epoch Chat', status: 'idle', updated_at: '1e300' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: true, antigravityConversations: agConvs });

  const panel = await executeBridgeTool('bridge_panel', {}, f.context);
  const byId = new Map(panel.sessions.filter(s => s.app === 'antigravity').map(s => [s.session_id, s]));
  assert.equal(byId.get('ag-num-ts')?.last_activity_at, numericEpochMs, 'numeric epoch string must map to integer last_activity_at');
  assert.equal(byId.get('ag-zero-ts')?.last_activity_at, null, '"0" must not fall through to Date.parse("0")');
  assert.equal(byId.get('ag-neg-ts')?.last_activity_at, null, '"-1" must not fall through to Date.parse("-1")');
  assert.equal(byId.get('ag-sub-ts')?.last_activity_at, null, 'sub-ms "0.5" must not truncate to 0');
  assert.equal(byId.get('ag-huge-ts')?.last_activity_at, null, 'out-of-range "1e300" must become null');

  // Record a valid Claude manual contact, then corrupt the Antigravity manual partition only.
  await executeBridgeTool('panel_send', {
    app: 'claude',
    session_id: f.claudeSessionId,
    message: 'Survives damaged AG manual partition',
    message_id: 'cl-survives-ag-corrupt',
  }, f.context);
  const ownerKey = hash(f.owner);
  const agManualDir = path.join(f.stateDir, 'manual', ownerKey, 'antigravity');
  fs.mkdirSync(agManualDir, { recursive: true });
  fs.writeFileSync(path.join(agManualDir, 'state.json'), '{not-valid-json');

  const contacts = await listAllBridgeContacts({ stateDir: f.stateDir, ownerThreadId: f.owner });
  assert.equal(contacts.byApp.get('claude')?.contacts.has(f.claudeSessionId), true, 'Claude manual contact survives damaged AG partition');
  assert.equal(contacts.warnings.length, 1, 'corrupted partition emits one deduplicated manual warning');
});

test('bridge_panel supports OpenCode cursor pagination, manual/<owner>/opencode/state.json isolation, history, and manual send', async t => {
  const ocSessions = new Map([
    ['ses_page1_a', { id: 'ses_page1_a', title: 'OpenCode Page 1', status: 'running', location: { directory: 'C:/work/oc1' }, projectID: 'proj-oc1', time: { updated: 1765274400000 } }],
    ['ses_page2_b', { id: 'ses_page2_b', title: 'OpenCode Page 2', status: 'idle', location: { directory: 'C:/work/oc2' }, projectID: 'proj-oc2', time: { updated: 1765270800000 } }],
  ]);
  const ocPages = new Map([
    ['first', { sessions: [ocSessions.get('ses_page1_a')], nextCursor: 'oc_cur_2' }],
    ['oc_cur_2', { sessions: [ocSessions.get('ses_page2_b')], nextCursor: null }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: true, opencodeSessions: ocSessions, opencodePages: ocPages });

  // Seed a historical Codex <-> OpenCode exchange on the page-2 session to verify last_contact_at survives pagination.
  const ownerLedger = createSession({ stateDir: f.stateDir, threadId: f.owner, cwd: f.cwd });
  const ocLedger = createSession({ stateDir: f.stateDir, threadId: 'opencode:ses_page2_b', cwd: f.cwd });
  const toOc2 = { from: { kind: 'codex', id: f.owner }, to: { kind: 'opencode', id: 'ses_page2_b' } };
  const fromOc2 = { from: { kind: 'opencode', id: 'ses_page2_b' }, to: { kind: 'codex', id: f.owner } };
  recordMessage(ownerLedger, { id: 'oc-hist-1', direction: 'to_opencode', route: toOc2, message: 'Earlier Codex -> OpenCode' });
  finishMessage(ownerLedger, 'oc-hist-1', { status: 'submitted', route: toOc2 });
  recordMessage(ocLedger, { id: 'oc-hist-2', direction: 'to_codex', route: fromOc2, message: 'Earlier OpenCode -> Codex' });
  finishMessage(ocLedger, 'oc-hist-2', { status: 'submitted', route: fromOc2 });

  // Page 1 returns OpenCode page-1 live session plus wrapped cursor for OpenCode page 2.
  const page1 = await executeBridgeTool('bridge_panel', {}, f.context);
  assert.deepEqual(page1.providers.map(p => [p.id, p.accent]), [
    ['claude', '#D97757'],
    ['antigravity', '#4F8EF7'],
    ['opencode', '#10B981'],
    ['dsh', '#2563EB'],
  ]);
  assert.equal(page1.sessions.some(s => s.app === 'opencode' && s.session_id === 'ses_page1_a' && s.status === 'running' && s.live), true);
  assert.equal(page1.providers.find(p => p.id === 'opencode')?.paginates_live, true);
  assert.equal(page1.providers.find(p => p.id === 'claude')?.paginates_live, undefined);
  assert.equal(page1[PANEL_CATALOG].providers.find(p => p.id === 'opencode')?.paginates_live, true);
  const nextCursor = page1[PANEL_CATALOG].next_cursor;
  assert.equal(typeof nextCursor, 'string');
  assert.ok(nextCursor.length > 0 && nextCursor.length <= MAX_PANEL_CURSOR_LENGTH);
  assert.deepEqual(page1[PANEL_CATALOG].pending_cursor_apps, ['opencode']);

  // Page 2 routes to OpenCode, returns ses_page2_b as live: true with its preserved last_contact_at, and clears next_cursor.
  const page2 = await executeBridgeTool('bridge_panel', { cursor: nextCursor }, f.context);
  assert.equal(page2[PANEL_CATALOG].next_cursor, null);
  assert.deepEqual(page2[PANEL_CATALOG].pending_cursor_apps, []);
  const ocPage2Row = page2[PANEL_CATALOG].sessions.find(s => s.app === 'opencode' && s.session_id === 'ses_page2_b');
  assert.ok(ocPage2Row);
  assert.equal(ocPage2Row.live, true);
  assert.equal(ocPage2Row.cwd, 'C:/work/oc2');
  assert.ok(ocPage2Row.last_contact_at > 0, 'page-2 OpenCode session retains last_contact_at from bridge history');

  // panel_send to OpenCode queues message, sets accepted_into_queue: true, posts Codex owner notice, and partitions manual ledger!
  const sendRes = await executeBridgeTool('panel_send', {
    app: 'opencode',
    session_id: 'ses_page1_a',
    message: 'Manual hello to OpenCode',
    message_id: 'oc-manual-1',
  }, f.context);
  assert.equal(sendRes.delivery.status, 'submitted');
  assert.equal(sendRes.delivery.to.app, 'opencode');
  assert.equal(sendRes.delivery.accepted_into_queue, true);
  assert.equal(sendRes.manual, true);
  assert.equal(sendRes.notice_status, 'submitted');
  assert.equal(f.ocSent.length, 1);
  assert.equal(f.ocSent[0].id, deterministicPromptId('oc-manual-1', { fromKind: 'codex', fromId: f.owner }));
  assert.match(f.ocSent[0].text, /manual="true"/);
  assert.match(f.notices[0].arguments.prompt, /^\[User sent to OpenCode session "ses_page1_a"; bridge message "oc-manual-1"; context only\]/);

  // Verify on-disk manual/<ownerKey>/opencode/state.json partition isolation.
  const ownerKey = hash(f.owner);
  const ocManualPath = path.join(f.stateDir, 'manual', ownerKey, 'opencode', 'state.json');
  assert.equal(fs.existsSync(ocManualPath), true);
  const ocManualLedger = JSON.parse(fs.readFileSync(ocManualPath, 'utf8'));
  assert.equal(ocManualLedger.app, 'opencode');
  assert.deepEqual(
    readManualRecords({ stateDir: f.stateDir, threadId: f.owner, app: 'opencode' }).map(r => r.message),
    ['Manual hello to OpenCode'],
  );
  assert.deepEqual(readManualRecords({ stateDir: f.stateDir, threadId: f.owner, app: 'claude' }), []);

  // panel_history joins both Codex <-> OpenCode directions cleanly with zero warnings.
  const hist = await executeBridgeTool('panel_history', { app: 'opencode', target_id: 'ses_page2_b' }, f.context);
  assert.equal(hist.app, 'opencode');
  assert.equal(hist.session_id, 'ses_page2_b');
  assert.deepEqual(hist.warnings, []);
  assert.deepEqual(hist.messages.map(m => [m.id, m.direction, m.message]), [
    ['oc-hist-1', 'to_opencode', 'Earlier Codex -> OpenCode'],
    ['oc-hist-2', 'to_codex', 'Earlier OpenCode -> Codex'],
  ]);

  // OpenCode failure degrades gracefully with sanitized warning (no secret leakage).
  f.ocState.listError = failure('Raw secret password=TOPSECRET http://127.0.0.1:4096', 'protocol_incompatible');
  const degraded = await executeBridgeTool('bridge_panel', {}, f.context);
  assert.equal(degraded.warnings.length, 1);
  assert.match(degraded.warnings[0], /OpenCode v2/);
  assert.doesNotMatch(JSON.stringify(degraded), /TOPSECRET/);

  // Invalid v2 panel cursor is rejected fail-closed with invalid_argument.
  const badV2Cursor = Buffer.from(JSON.stringify({ v: 2, q: [['antigravity', 'bad']] })).toString('base64url');
  await assert.rejects(
    executeBridgeTool('bridge_panel', { cursor: badV2Cursor }, f.context),
    err => err.reason === 'invalid_argument',
  );
});

test('security M6 & L10c: panel v2 cursor supports 2048 chars losslessly, unwraps Claude-only queue, rejects duplicate providers, warns on truncation, and preserves contactsResult warnings on page 2+', async t => {
  assert.equal(MAX_PANEL_CURSOR_LENGTH, 2048);

  // 1. Realistic 282-char Claude v1 cursor + realistic 200-char OpenCode cursor encode/decode losslessly.
  const realisticClaudeCursor = 'c'.repeat(282);
  const realisticOpenCodeCursor = 'o'.repeat(200);
  const encoded = encodePanelCursor([
    { app: 'claude', cursor: realisticClaudeCursor },
    { app: 'opencode', cursor: realisticOpenCodeCursor },
  ]);
  assert.equal(encoded.truncated, false);
  assert.ok(typeof encoded.cursor === 'string' && encoded.cursor.length > 512 && encoded.cursor.length <= 2048);
  const decoded = decodePanelCursor(encoded.cursor);
  assert.deepEqual(decoded, {
    current: { app: 'claude', cursor: realisticClaudeCursor },
    rest: [{ app: 'opencode', cursor: realisticOpenCodeCursor }],
  });

  // 2. Claude-only queue unwraps directly to raw v1 cursor string (zero wrapper overhead).
  const claudeOnly = encodePanelCursor([{ app: 'claude', cursor: realisticClaudeCursor }]);
  assert.deepEqual(claudeOnly, { cursor: realisticClaudeCursor, truncated: false });

  // 3. Duplicate provider IDs in forged v2 cursor are rejected with invalid_argument.
  const dupCursor = Buffer.from(JSON.stringify({ v: 2, q: [['opencode', 'cur_1'], ['opencode', 'cur_2']] })).toString('base64url');
  assert.throws(() => decodePanelCursor(dupCursor), err => err.reason === 'invalid_argument');

  // 4. Overflow beyond 2048 chars signals truncated: true and emits a warning in bridge_panel instead of silently dropping pages.
  const hugeCursor = encodePanelCursor([
    { app: 'claude', cursor: 'a'.repeat(1400) },
    { app: 'opencode', cursor: 'b'.repeat(400) },
  ]);
  assert.equal(hugeCursor.truncated, true);
  assert.equal(hugeCursor.cursor, 'a'.repeat(1400), 'truncating down to Claude-only still unwraps raw v1 cursor');

  // 5. End-to-end bridge_panel test: duplicate v2 cursor rejected, AND page 2+ preserves contactsResult.warnings!
  const ocSessions = new Map([
    ['ses_warn_p1', { id: 'ses_warn_p1', title: 'OC Page 1', status: 'idle', time: { updated: 1765274400000 } }],
    ['ses_warn_p2', { id: 'ses_warn_p2', title: 'OC Page 2', status: 'idle', time: { updated: 1765270800000 } }],
  ]);
  const ocPages = new Map([
    ['first', { sessions: [ocSessions.get('ses_warn_p1')], nextCursor: 'oc_warn_cur_2' }],
    ['oc_warn_cur_2', { sessions: [ocSessions.get('ses_warn_p2')], nextCursor: null }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, opencodeSessions: ocSessions, opencodePages: ocPages });

  await assert.rejects(
    executeBridgeTool('bridge_panel', { cursor: dupCursor }, f.context),
    err => err.reason === 'invalid_argument',
  );

  // Corrupt the Antigravity manual partition so listAllBridgeContacts emits a history warning.
  const ownerKey = hash(f.owner);
  const agManualDir = path.join(f.stateDir, 'manual', ownerKey, 'antigravity');
  fs.mkdirSync(agManualDir, { recursive: true });
  fs.writeFileSync(path.join(agManualDir, 'state.json'), '{broken-json');

  const p1 = await executeBridgeTool('bridge_panel', {}, f.context);
  assert.ok(p1[PANEL_CATALOG].next_cursor);
  assert.equal(p1[PANEL_CATALOG].warnings.length, 1);

  const p2 = await executeBridgeTool('bridge_panel', { cursor: p1[PANEL_CATALOG].next_cursor }, f.context);
  assert.equal(p2[PANEL_CATALOG].warnings.length, 1, 'page 2+ for non-default provider must preserve contactsResult.warnings');
  assert.deepEqual(p2[PANEL_CATALOG].warnings, p1[PANEL_CATALOG].warnings);
  assert.deepEqual(p2.warnings, p1.warnings);

  // 6. Cursor exceeding MAX_PANEL_CURSOR_LENGTH emits an explicit warning in bridge_panel instead of silently dropping pages.
  const fOverflow = await setupUnifiedPanelFixture(t, {
    withClaude: false,
    opencodeSessions: ocSessions,
    opencodePages: new Map([['first', { sessions: [ocSessions.get('ses_warn_p1')], nextCursor: 'z'.repeat(2100) }]]),
  });
  const overflowPage = await executeBridgeTool('bridge_panel', {}, fOverflow.context);
  assert.equal(overflowPage[PANEL_CATALOG].next_cursor, null);
  assert.deepEqual(overflowPage[PANEL_CATALOG].pending_cursor_apps, []);
  assert.ok(overflowPage.warnings.some(w => /catalog cursor/i.test(w)), 'overflow must emit public warning');
  assert.ok(overflowPage[PANEL_CATALOG].warnings.some(w => /catalog cursor/i.test(w)), 'overflow must emit catalog warning');
});

test('Wave 2 pending_cursor_apps tracks exact providers with remaining pages across Claude-only and multi-provider pagination', async t => {
  // Create enough archived Claude session files across projects so Claude produces a real pagination cursor (>250 archived files).
  const ocSessions = new Map([
    ['ses_p1', { id: 'ses_p1', title: 'OC Page 1', status: 'idle', time: { updated: 1765274400000 } }],
    ['ses_p2', { id: 'ses_p2', title: 'OC Page 2', status: 'running', time: { updated: 1765270800000 } }],
  ]);

  // Helper to seed >256 Claude project dirs (MAX_PROJECTS = 256) so Claude emits a real next_cursor fast.
  function seedArchivedClaude(claudeConfigDir, count = 258) {
    const projectsRoot = path.join(claudeConfigDir, 'projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    for (let i = 0; i < count; i++) {
      fs.mkdirSync(path.join(projectsRoot, `archived-proj-${String(i).padStart(4, '0')}`), { recursive: true });
    }
  }

  // Case 1: Claude has page 2+ archived pages, OpenCode finished on page 1 -> pending_cursor_apps is ['claude'] ONLY!
  {
    const f = await setupUnifiedPanelFixture(t, {
      withClaude: true,
      opencodeSessions: new Map([['ses_p1', ocSessions.get('ses_p1')]]),
    });
    seedArchivedClaude(f.context.env.CLAUDE_CONFIG_DIR);
    const p1 = await executeBridgeTool('bridge_panel', {}, f.context);
    assert.ok(p1[PANEL_CATALOG].next_cursor, 'Claude must emit a continuation cursor');
    assert.deepEqual(p1[PANEL_CATALOG].pending_cursor_apps, ['claude']);
  }

  // Case 2: BOTH Claude and OpenCode have page 2 -> page 1 emits ['claude', 'opencode'], draining Claude leaves ['opencode'], draining OpenCode leaves []!
  {
    const ocPages = new Map([
      ['first', { sessions: [ocSessions.get('ses_p1')], nextCursor: 'oc_cur_p2' }],
      ['oc_cur_p2', { sessions: [ocSessions.get('ses_p2')], nextCursor: null }],
    ]);
    const f = await setupUnifiedPanelFixture(t, { withClaude: true, opencodeSessions: ocSessions, opencodePages: ocPages });
    seedArchivedClaude(f.context.env.CLAUDE_CONFIG_DIR);
    const p1 = await executeBridgeTool('bridge_panel', {}, f.context);
    assert.ok(p1[PANEL_CATALOG].next_cursor);
    assert.deepEqual(p1[PANEL_CATALOG].pending_cursor_apps, ['claude', 'opencode']);

    // Drain Claude's remaining page(s); once Claude completes, pending_cursor_apps narrows to ['opencode']!
    let cursor = p1[PANEL_CATALOG].next_cursor;
    let apps = p1[PANEL_CATALOG].pending_cursor_apps;
    let guard = 0;
    while (apps.includes('claude') && guard++ < 10) {
      const next = await executeBridgeTool('bridge_panel', { cursor }, f.context);
      cursor = next[PANEL_CATALOG].next_cursor;
      apps = next[PANEL_CATALOG].pending_cursor_apps;
    }
    assert.deepEqual(apps, ['opencode'], 'once Claude finishes, pending_cursor_apps must contain only opencode');
    assert.ok(cursor);

    const ocPage2 = await executeBridgeTool('bridge_panel', { cursor }, f.context);
    assert.equal(ocPage2[PANEL_CATALOG].next_cursor, null);
    assert.deepEqual(ocPage2[PANEL_CATALOG].pending_cursor_apps, []);
    assert.equal(ocPage2[PANEL_CATALOG].sessions.some(s => s.app === 'opencode' && s.session_id === 'ses_p2' && s.live), true);
  }
});

test('runCoalescedPanelScan isolates differing env/adapters and isolates Caller 1 abort diagnostics from Caller 2 healthy shared scan', async t => {
  const fixture = await nativeFixture(t);
  t.after(() => resetDiagnosticsCache());
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const owner = `codex-panel-iso-${crypto.randomUUID()}`;
  const regA = path.join(fixture.root, 'reg-a');
  const regB = path.join(fixture.root, 'reg-b');
  const claudeA = path.join(fixture.root, 'claude-a');
  const claudeB = path.join(fixture.root, 'claude-b');
  fs.mkdirSync(regA, { recursive: true });
  fs.mkdirSync(regB, { recursive: true });
  fs.mkdirSync(path.join(claudeA, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(claudeB, 'projects'), { recursive: true });
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\panel-iso-${crypto.randomUUID()}`
    : path.join(fixture.root, 'panel-iso.sock');

  const makeGateAdapter = label => {
    let calls = 0;
    let release;
    let startedResolve;
    const started = new Promise(resolve => { startedResolve = resolve; });
    const adapter = {
      async list({ signal }) {
        calls++;
        const gate = new Promise((resolve, reject) => {
          release = resolve;
          signal?.addEventListener('abort', () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
        startedResolve?.();
        await gate;
        return {
          conversations: [{ conversation_id: `ag-${label}`, title: `Chat ${label}`, status: 'idle', updated_at: '2026-12-11T10:00:00Z' }],
          warnings: [],
        };
      },
    };
    return { adapter, started, release: () => release?.(), calls: () => calls };
  };

  // 1. Differing injected adapters never coalesce.
  const g1 = makeGateAdapter('one');
  const g2 = makeGateAdapter('two');
  const p1 = executeBridgeTool('bridge_panel', {}, {
    stateDir: fixture.stateDir,
    registryDir: regA,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeA, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: g1.adapter,
  });
  await g1.started;
  const p2 = executeBridgeTool('bridge_panel', {}, {
    stateDir: fixture.stateDir,
    registryDir: regA,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeA, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: g2.adapter,
  });
  await g2.started;
  assert.equal(g1.calls(), 1);
  assert.equal(g2.calls(), 1);
  g1.release();
  g2.release();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.sessions[0].session_id, 'ag-one');
  assert.equal(res2.sessions[0].session_id, 'ag-two');

  // 2. Same adapter with differing provider-routing env (CLAUDE_CONFIG_DIR) or registryDir never coalesce.
  let envScanCalls = 0;
  const releases = [];
  const startedWaiters = [];
  const sharedEnvAdapter = {
    async list() {
      const idx = ++envScanCalls;
      let rel;
      const gate = new Promise(resolve => { rel = resolve; });
      releases.push(rel);
      startedWaiters.shift()?.();
      await gate;
      return {
        conversations: [{ conversation_id: `ag-env-${idx}`, title: `Env ${idx}`, status: 'idle', updated_at: '2026-12-11T10:00:00Z' }],
        warnings: [],
      };
    },
  };
  const nextStarted = () => new Promise(resolve => startedWaiters.push(resolve));
  const waitE1 = nextStarted();
  const e1 = executeBridgeTool('bridge_panel', {}, {
    stateDir: fixture.stateDir,
    registryDir: regA,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeA, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: sharedEnvAdapter,
  });
  await waitE1;
  const waitE2 = nextStarted();
  const e2 = executeBridgeTool('bridge_panel', {}, {
    stateDir: fixture.stateDir,
    registryDir: regA,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeB, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: sharedEnvAdapter,
  });
  await waitE2;
  const waitE3 = nextStarted();
  const e3 = executeBridgeTool('bridge_panel', {}, {
    stateDir: fixture.stateDir,
    registryDir: regB,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeA, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: sharedEnvAdapter,
  });
  await waitE3;
  assert.equal(envScanCalls, 3, 'differing CLAUDE_CONFIG_DIR and registryDir must not coalesce');
  for (const rel of releases) rel();
  await Promise.all([e1, e2, e3]);

  // 3. Caller 1 aborting a coalesced scan must NOT flush Caller 2's healthy shared scan spans to disk under Caller 1's trace!
  const isoStateDir = path.join(fixture.root, 'diag-iso-state');
  fs.mkdirSync(isoStateDir, { recursive: true, mode: 0o700 });
  let releaseShared;
  let sharedStartedResolve;
  const sharedStarted = new Promise(resolve => { sharedStartedResolve = resolve; });
  const diagAdapter = {
    async list({ signal }) {
      const gate = new Promise((resolve, reject) => {
        releaseShared = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
      sharedStartedResolve();
      await gate;
      await diagSpan({ comp: 'antigravity', phase: 'shared_post_abort', detail: 'healthy_shared_span' }, () => {});
      return {
        conversations: [{ conversation_id: 'ag-shared-clean', title: 'Healthy Shared', status: 'idle', updated_at: '2026-12-11T10:00:00Z' }],
        warnings: [],
      };
    },
  };
  const sharedBaseCtx = {
    stateDir: isoStateDir,
    registryDir: regA,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CLAUDE_CONFIG_DIR: claudeA, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: diagAdapter,
  };
  const ac1 = new AbortController();
  const c1 = executeBridgeTool('bridge_panel', {}, { ...sharedBaseCtx, signal: ac1.signal });
  await sharedStarted;
  const c2 = executeBridgeTool('bridge_panel', {}, sharedBaseCtx);
  await new Promise(resolve => setImmediate(resolve));

  ac1.abort();
  await assert.rejects(c1, { name: 'AbortError' });
  releaseShared();
  const c2Result = await c2;
  assert.equal(c2Result.sessions[0].session_id, 'ag-shared-clean');

  const flushed = readDiagnosticEvents({ stateDir: isoStateDir, limit: 100 });
  assert.equal(
    flushed.some(ev => ev.phase === 'shared_post_abort' || ev.detail === 'healthy_shared_span'),
    false,
    `Caller 2 healthy shared scan spans must never leak under Caller 1 aborted trace: ${JSON.stringify(flushed)}`,
  );
});

test('R5-P1-1: joined bridge_panel waiter succeeds without poisoning when Waiter 1 deadline expires during Claude verifiedClaudeSessions', async t => {
  const f = await setupUnifiedPanelFixture(t, { withClaude: true });
  let probeCalls = 0;
  let firstStartedResolve;
  let releaseProbe;
  let probeAborted = false;
  const firstStarted = new Promise(resolve => { firstStartedResolve = resolve; });
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:05 2026';
  const sharedCtx = {
    ...f.context,
    processProbe: (_pid, { signal } = {}) => {
      probeCalls++;
      firstStartedResolve?.();
      return new Promise((resolve, reject) => {
        releaseProbe = () => resolve({ start: procStart });
        const onAbort = () => {
          probeAborted = true;
          reject(signal.reason ?? new Error('aborted'));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const shortCall = startCall({ deadlineMs: 5_000 });
  t.after(() => shortCall.dispose());
  const p1 = executeBridgeTool('bridge_panel', {}, { ...sharedCtx, signal: shortCall.signal });
  await firstStarted;
  const p2 = executeBridgeTool('bridge_panel', {}, sharedCtx);
  await new Promise(resolve => setImmediate(resolve));
  shortCall.cancel(new CallDeadlineError(shortCall.signal));

  await assert.rejects(p1, err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline');
  assert.equal(probeAborted, false, 'short-deadline waiter 1 must not abort upstream probe while waiter 2 is waiting');
  releaseProbe();
  const r2 = await p2;
  assert.equal(r2.sessions.some(s => s.app === 'claude' && s.session_id === f.claudeSessionId && s.live), true);
  assert.equal(probeCalls, 1, 'waiter 2 finishes on the single shared probe without a redundant scan');
});

test('R7-1: runCoalescedPanelScan handles structuredClone throws and synchronous retry throws without UnhandledPromiseRejection or hanging', async t => {
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // 1. structuredClone throw rejects the caller cleanly without emitting unhandledRejection.
  {
    const f = await setupUnifiedPanelFixture(t, { withClaude: true });
    const origClone = globalThis.structuredClone;
    let cloneCalls = 0;
    t.mock.method(globalThis, 'structuredClone', value => {
      if (++cloneCalls === 1) throw new DOMException('Simulated clone failure', 'DataCloneError');
      return origClone(value);
    });
    await assert.rejects(
      executeBridgeTool('bridge_panel', {}, f.context),
      err => err.name === 'DataCloneError',
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandled.length, 0, 'structuredClone failure must not trigger unhandledRejection');
  }

  // 2. Synchronous throw inside retry path (waiter 2 signal expires right before recursive runCoalescedPanelScan) rejects cleanly without hanging or unhandledRejection.
  {
    const f = await setupUnifiedPanelFixture(t, { withClaude: false });
    const origNow = performance.now.bind(performance);
    let offset = 0;
    let armed = false;
    let nowCallsAfterReject = 0;
    t.mock.method(performance, 'now', () => {
      if (armed) {
        nowCallsAfterReject++;
        // Call 1 (throwIfStopped in error handler): still before call2 deadline (90s)
        // Call 2 (remainingMs(upstream) in error handler): past upstream deadline (55s)
        // Call 3+ (throwIfStopped inside recursive runCoalescedPanelScan): past call2 deadline (90s) -> throws synchronously!
        if (nowCallsAfterReject >= 3) return origNow() + 130_000;
      }
      return origNow() + offset;
    });

    let startedResolve;
    const started = new Promise(resolve => { startedResolve = resolve; });
    let rejectUpstream;
    const gateAntigravity = {
      async list({ signal }) {
        startedResolve?.();
        return new Promise((_resolve, reject) => {
          rejectUpstream = () => {
            offset = 60_000; // Upstream (55s) is expired, while waiter 2 (90s) still has 30s left on entry to error handler.
            armed = true;
            reject(new CallDeadlineError(signal));
          };
        });
      },
    };
    const ctx = { ...f.context, antigravity: gateAntigravity };
    const call1 = startCall({ deadlineMs: 55_000 });
    const call2 = startCall({ deadlineMs: 90_000 });
    t.after(() => { call1.dispose(); call2.dispose(); });

    const p1 = executeBridgeTool('bridge_panel', {}, { ...ctx, signal: call1.signal });
    await started;
    const p2 = executeBridgeTool('bridge_panel', {}, { ...ctx, signal: call2.signal });
    await new Promise(resolve => setImmediate(resolve));

    rejectUpstream();
    await assert.rejects(p1, { code: 'BRIDGE_DEADLINE' });
    await assert.rejects(p2, { code: 'BRIDGE_DEADLINE' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandled.length, 0, 'synchronous throw in coalesced retry must not trigger unhandledRejection');
  }
});

test('R7-2: panelScanKey isolates NODE_DEBUG/NODE_DEBUG_NATIVE, absent vs empty env values, and process.env identity', async t => {
  const fixture = await nativeFixture(t);
  const owner = `codex-panel-key-${crypto.randomUUID()}`;
  const regDir = path.join(fixture.root, 'reg');
  const claudeDir = path.join(fixture.root, 'claude');
  fs.mkdirSync(regDir, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\panel-key-${crypto.randomUUID()}`
    : path.join(fixture.root, 'panel-key.sock');

  const runConcurrentPair = async (ctxA, ctxB) => {
    let calls = 0;
    const releases = [];
    const started = [];
    const adapter = {
      async list() {
        const idx = ++calls;
        let rel;
        const gate = new Promise(resolve => { rel = resolve; });
        releases.push(rel);
        started.shift()?.();
        await gate;
        return {
          conversations: [{ conversation_id: `ag-key-${idx}`, title: `Key ${idx}`, status: 'idle', updated_at: '2026-12-28T10:00:00Z' }],
          warnings: [],
        };
      },
    };
    const waitStart = () => new Promise(resolve => started.push(resolve));
    const w1 = waitStart();
    const p1 = executeBridgeTool('bridge_panel', {}, { ...ctxA, antigravity: adapter });
    await w1;
    const w2 = waitStart();
    const p2 = executeBridgeTool('bridge_panel', {}, { ...ctxB, antigravity: adapter });
    await w2;
    assert.equal(calls, 2);
    for (const rel of releases) rel();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.notEqual(r1.sessions[0].session_id, r2.sessions[0].session_id);
  };

  const baseEnv = {
    CODEX_APP_TOOLS_PIPE_PATH: pipePath,
    CLAUDE_CONFIG_DIR: claudeDir,
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
  };
  const baseCtx = env => ({
    stateDir: fixture.stateDir,
    registryDir: regDir,
    metadata: { 'x-codex-turn-metadata': { thread_id: owner } },
    env,
  });

  // 1. NODE_DEBUG, NODE_DEBUG_NATIVE, and NODE_OPTIONS differences never coalesce.
  await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, NODE_DEBUG: 'http' }));
  await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, NODE_DEBUG_NATIVE: '1' }));
  await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, NODE_OPTIONS: '--trace-tls' }));
  await runConcurrentPair(
    baseCtx({ ...baseEnv, NODE_OPTIONS: '--max-old-space-size=4096' }),
    baseCtx({ ...baseEnv, NODE_OPTIONS: '--tls-keylog=/tmp/keys.log' }),
  );
  if (process.platform === 'win32') {
    await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, node_options: '--trace-tls' }));
  }

  // 2. Absent env key vs explicit empty string '' never coalesce.
  await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, USERPROFILE: '' }));
  await runConcurrentPair(baseCtx({ ...baseEnv }), baseCtx({ ...baseEnv, HOME: '' }));

  // 3. config.env === process.env vs shallow copy { ...process.env } never coalesce.
  const envKeys = ['CODEX_APP_TOOLS_PIPE_PATH', 'CLAUDE_CONFIG_DIR', 'MULTI_AGENT_BRIDGE_DAEMON'];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });
  Object.assign(process.env, baseEnv);
  await runConcurrentPair(
    { stateDir: fixture.stateDir, registryDir: regDir, metadata: { 'x-codex-turn-metadata': { thread_id: owner } } },
    { stateDir: fixture.stateDir, registryDir: regDir, metadata: { 'x-codex-turn-metadata': { thread_id: owner } }, env: { ...process.env } },
  );
});

test('R7-3: list_conversations propagates every OpenCode caller error and matches win32 MULTI_AGENT_BRIDGE_CLIENT case-insensitively', async t => {
  const fixture = await nativeFixture(t);
  let lists = 0;
  const opencode = {
    async list() { lists++; return { conversations: [], warnings: [] }; },
    async get() { return null; },
  };

  // 1. Spoofed OpenCode caller metadata without opencodeClient or MULTI_AGENT_BRIDGE_CLIENT must reject (never swallowed!).
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'opencode' }, {
      stateDir: fixture.stateDir,
      env: {},
      metadata: { [OPENCODE_META_KEY]: 'ses_spoof_caller' },
      opencode,
    }),
    { reason: 'caller_invalid' },
  );

  // 2. Malformed OpenCode caller metadata without explicit client also propagates caller_invalid.
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'opencode' }, {
      stateDir: fixture.stateDir,
      env: {},
      metadata: { [OPENCODE_META_KEY]: 'not-a-valid-session-id' },
      opencode,
    }),
    { reason: 'caller_invalid' },
  );

  // 3. Lowercase multi_agent_bridge_client on win32 is recognized by isExplicitClient even with inherited CLAUDE_CODE_MESSAGING_SOCKET.
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'opencode' }, {
      platform: 'win32',
      stateDir: fixture.stateDir,
      env: {
        CLAUDE_CODE_MESSAGING_SOCKET: 'stale-parent-socket',
        multi_agent_bridge_client: 'opencode',
      },
      metadata: { [OPENCODE_META_KEY]: 'ses_missing_on_server' },
      opencode,
    }),
    { reason: 'caller_invalid' },
  );
  assert.equal(lists, 0, 'provider.list must never run when OpenCode caller verification fails');
});

test('R7-4: replay() on recorded id_conflict gives inspect-only advice without telling the caller to use retry_failed', async t => {
  const agConvs = new Map([
    ['ag-replay-1', { conversation_id: 'ag-replay-1', title: 'AG Replay', status: 'idle' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, antigravityConversations: agConvs });
  const ownerLedger = createSession({ stateDir: f.stateDir, threadId: f.owner, cwd: f.cwd });
  const route = { from: { kind: 'codex', id: f.owner }, to: { kind: 'antigravity', id: 'ag-replay-1' } };
  const messageId = 'conflict-replay-id';
  const text = 'Recorded id_conflict text';
  recordMessage(ownerLedger, { id: messageId, direction: 'to_antigravity', route, message: text });
  finishMessage(ownerLedger, messageId, { status: 'failed', route, reason: 'id_conflict', error: 'Prior id_conflict' });

  for (const retry_failed of [false, true]) {
    await assert.rejects(
      executeBridgeTool('send', {
        app: 'antigravity',
        target_id: 'ag-replay-1',
        message: text,
        message_id: messageId,
        ...(retry_failed ? { retry_failed: true } : {}),
      }, f.context),
      err => {
        assert.equal(err.reason, 'id_conflict');
        assert.deepEqual(err.outcome, {
          delivered: false,
          retry: 'inspect',
          reason: 'id_conflict',
          record: { message_id: messageId, status: 'failed' },
        });
        assert.match(err.message, /No new send was made\./);
        assert.match(err.message, /list_deliveries/);
        assert.match(err.message, /do not reuse this message_id/);
        assert.doesNotMatch(err.message, /retry_failed/);
        return true;
      },
    );
  }
  assert.equal(f.agSent.length, 0);
});

test('R11 C8-P2-2: executeBridgeTool preserves diagnostic ok/lvl/reason/delivered/retry for panel_send and panel_retry_notice settled failure and degraded notice outcomes', async t => {
  const agConvs = new Map([
    ['ag-diag-1', { conversation_id: 'ag-diag-1', title: 'AG Diag Target', status: 'idle' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, antigravityConversations: agConvs });
  t.after(() => resetDiagnosticsCache());
  const warnContext = { ...f.context, env: { ...f.context.env, MULTI_AGENT_BRIDGE_LOG: 'warn' } };

  // 1. Healthy panel_send produces 0 disk writes at default warn level.
  const okSend = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-diag-1',
    message: 'Healthy manual send',
    message_id: 'diag-ok-1',
  }, warnContext);
  assert.equal(okSend.delivery.status, 'submitted');
  assert.equal(okSend.notice_status, 'submitted');
  assert.deepEqual(readDiagnosticEvents({ stateDir: f.stateDir, op: 'panel_send' }), []);

  // 2. Settled primary failure on panel_send logs finish event with ok:false, lvl:'error', reason:'target_unavailable', delivered:false, retry:'after_fix'.
  const failedSend = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-missing-diag',
    message: 'Will fail target_unavailable',
    message_id: 'diag-fail-1',
  }, warnContext);
  assert.equal(failedSend.delivery.status, 'failed');
  assert.equal(failedSend.outcome.reason, 'target_unavailable');
  const failEvents = readDiagnosticEvents({ stateDir: f.stateDir, op: 'panel_send' }).filter(e => e.phase === 'finish');
  assert.equal(failEvents.length, 1);
  assert.equal(failEvents[0].ok, false);
  assert.equal(failEvents[0].lvl, 'error');
  assert.equal(failEvents[0].reason, 'target_unavailable');
  assert.equal(failEvents[0].delivered, false);
  assert.equal(failEvents[0].retry, 'after_fix');

  // 3. Settled primary success + degraded notice failure on panel_send logs ok:true, lvl:'warn', reason:'submitted', delivered:true, retry:'no'.
  f.failureMode.current = 'schema';
  const degradedSend = await executeBridgeTool('panel_send', {
    app: 'antigravity',
    session_id: 'ag-diag-1',
    message: 'Primary succeeds but notice fails',
    message_id: 'diag-degraded-1',
  }, warnContext);
  assert.equal(degradedSend.delivery.status, 'submitted');
  assert.equal(degradedSend.notice_status, 'failed');
  assert.equal(degradedSend.notice_outcome.delivered, false);
  const allPanelSendFinishes = readDiagnosticEvents({ stateDir: f.stateDir, op: 'panel_send' }).filter(e => e.phase === 'finish');
  assert.equal(allPanelSendFinishes.length, 2);
  const degradedFinish = allPanelSendFinishes[1];
  assert.equal(degradedFinish.ok, true);
  assert.equal(degradedFinish.lvl, 'warn');
  assert.equal(degradedFinish.reason, 'submitted');
  assert.equal(degradedFinish.delivered, true);
  assert.equal(degradedFinish.retry, 'no');

  // 4. Settled failure on panel_retry_notice logs ok:false, lvl:'error', reason:'protocol_incompatible', delivered:false, retry:'after_fix'.
  const failedRetry = await executeBridgeTool('panel_retry_notice', {
    app: 'antigravity',
    session_id: 'ag-diag-1',
    message_id: 'diag-degraded-1',
  }, warnContext);
  assert.equal(failedRetry.notice_status, 'failed');
  assert.equal(failedRetry.notice_outcome.reason, 'protocol_incompatible');
  const retryFinishes = readDiagnosticEvents({ stateDir: f.stateDir, op: 'panel_retry_notice' }).filter(e => e.phase === 'finish');
  assert.equal(retryFinishes.length, 1);
  assert.equal(retryFinishes[0].ok, false);
  assert.equal(retryFinishes[0].lvl, 'error');
  assert.equal(retryFinishes[0].reason, 'protocol_incompatible');
  assert.equal(retryFinishes[0].delivered, false);
  assert.equal(retryFinishes[0].retry, 'after_fix');

  // 5. Healthy panel_retry_notice logs nothing new at warn level.
  f.failureMode.current = null;
  const okRetry = await executeBridgeTool('panel_retry_notice', {
    app: 'antigravity',
    session_id: 'ag-diag-1',
    message_id: 'diag-degraded-1',
  }, warnContext);
  assert.equal(okRetry.notice_status, 'submitted');
  assert.equal(readDiagnosticEvents({ stateDir: f.stateDir, op: 'panel_retry_notice' }).filter(e => e.phase === 'finish').length, 1);
});

test('R11 C9-P2-1: panel_send pre-primary refusals (queued_message_too_long, target_unavailable) return consistent outcome with record and retry:new_id matching replay', async t => {
  const agConvs = new Map([
    ['ag-idle', { conversation_id: 'ag-idle', title: 'AG Idle', status: 'idle' }],
  ]);
  const f = await setupUnifiedPanelFixture(t, { withClaude: false, antigravityConversations: agConvs });

  // 1. Pre-primary queued_message_too_long refusal returns record + retry: 'new_id' immediately AND on replay.
  const overlongArgs = {
    app: 'antigravity',
    session_id: 'ag-idle',
    message: 'x'.repeat(20_000),
    message_id: 'r11-preprimary-overlong',
  };
  const overlongFresh = await executeBridgeTool('panel_send', overlongArgs, { ...f.context, platform: 'win32' });
  assert.equal(overlongFresh.delivery.status, 'failed');
  assert.deepEqual(overlongFresh.outcome, {
    delivered: false,
    retry: 'new_id',
    reason: 'queued_message_too_long',
    record: { message_id: 'r11-preprimary-overlong', status: 'failed' },
  });
  const overlongReplay = await executeBridgeTool('panel_send', overlongArgs, { ...f.context, platform: 'win32' });
  assert.deepEqual(overlongReplay.outcome, overlongFresh.outcome);

  // 2. Pre-primary target_unavailable refusal returns record + retry: 'after_fix' immediately AND on replay.
  const missingArgs = {
    app: 'antigravity',
    session_id: 'ag-does-not-exist',
    message: 'Short text',
    message_id: 'r11-preprimary-missing',
  };
  const missingFresh = await executeBridgeTool('panel_send', missingArgs, f.context);
  assert.equal(missingFresh.delivery.status, 'failed');
  assert.deepEqual(missingFresh.outcome, {
    delivered: false,
    retry: 'after_fix',
    reason: 'target_unavailable',
    record: { message_id: 'r11-preprimary-missing', status: 'failed' },
  });
  const missingReplay = await executeBridgeTool('panel_send', missingArgs, f.context);
  assert.deepEqual(missingReplay.outcome, missingFresh.outcome);
  assert.equal(f.agSent.length, 0);
  assert.equal(f.notices.length, 0);
});

test('R11 C1-P2-1: bridge-service forwards platform to defaultStateDir and uses platform-aware case-insensitive last-key env lookups for hints and Claude identity', async t => {
  const fixture = await nativeFixture(t);
  const goodState = path.join(fixture.root, 'good-state');
  const badStateFile = path.join(fixture.root, 'bad-state-file');
  const absentRegistry = path.join(fixture.root, 'absent-registry');
  fs.mkdirSync(goodState, { recursive: true });
  fs.writeFileSync(badStateFile, 'not-a-directory');

  // 1. defaultStateDir receives context.platform: last-key case-insensitive on win32, exact-case on darwin.
  const winOverrideWins = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: badStateFile,
      multi_agent_bridge_state_dir: goodState,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(winOverrideWins.checks.find(c => c.name === 'state_directory')?.status, 'pass');

  const winLowerBadWins = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: goodState,
      multi_agent_bridge_state_dir: badStateFile,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(winLowerBadWins.checks.find(c => c.name === 'state_directory')?.status, 'fail');

  const darwinIgnoresLower = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'darwin',
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: goodState,
      multi_agent_bridge_state_dir: badStateFile,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(darwinIgnoresLower.checks.find(c => c.name === 'state_directory')?.status, 'pass');

  // 2. usesClaudeIdentity respects platform-aware last-key CLAUDE_CODE_MESSAGING_SOCKET.
  assert.equal(usesClaudeIdentity({ platform: 'win32' }, { claude_code_messaging_socket: '\\\\.\\pipe\\x' }), true);
  assert.equal(usesClaudeIdentity({ platform: 'win32' }, { CLAUDE_CODE_MESSAGING_SOCKET: '\\\\.\\pipe\\x', claude_code_messaging_socket: '' }), false);
  assert.equal(usesClaudeIdentity({ platform: 'darwin' }, { claude_code_messaging_socket: '/tmp/x.sock' }), false);
  assert.equal(usesClaudeIdentity({ platform: 'darwin' }, { CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/x.sock', claude_code_messaging_socket: '' }), true);

  // 3. ambientAntigravityHint respects platform-aware last-key env lookups.
  const agWinLower = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      antigravity_conversation_id: 'ag-lower-hint',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(agWinLower.application, 'antigravity');

  const agWinCleared = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'ag-stale',
      antigravity_conversation_id: '',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(agWinCleared.application, 'unknown');

  const agDarwinLower = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'darwin',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      antigravity_conversation_id: 'ag-lower-hint',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.equal(agDarwinLower.application, 'unknown');

  // 4. codexHint respects platform-aware last-key env lookups.
  const codexWinLower = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      codex_thread_id: 'startup-lower-only',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.match(codexWinLower.checks.find(c => c.name === 'caller')?.detail ?? '', /Codex task context/);

  const codexWinCleared = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'win32',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      CODEX_THREAD_ID: 'startup-stale',
      codex_thread_id: '',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.doesNotMatch(codexWinCleared.checks.find(c => c.name === 'caller')?.detail ?? '', /Codex task context/);

  const codexDarwinLower = await executeBridgeTool('bridge_doctor', {}, {
    platform: 'darwin',
    stateDir: goodState,
    registryDir: absentRegistry,
    parentPid: 2_147_483_647,
    env: {
      codex_thread_id: 'startup-lower-only',
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  assert.doesNotMatch(codexDarwinLower.checks.find(c => c.name === 'caller')?.detail ?? '', /Codex task context/);
});
