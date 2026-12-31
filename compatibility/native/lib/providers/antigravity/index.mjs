// Antigravity provider facade: Language Server / PSK host discovery, agentapi delivery, and diagnostics.
// Wraps Antigravity 3-surface host routing and CLI delivery behind the standard provider contract.

import fs from 'node:fs';
import path from 'node:path';
import { beforeWrite, remainingMs, startCall, throwIfStopped } from '../../call-time.mjs';
import { isLocalAbsolutePath } from '../../child-env.mjs';
import { diagSpan, hashRef } from '../../diagnostics.mjs';
import { failure } from '../../outcome.mjs';
import { codexPeerContent, formatSenderLabel, quoted, sanitizeSingleLine } from '../../peer-framing.mjs';
import { ownerId } from '../../store.mjs';
import { validateAntigravityMessageArgs } from './binary.mjs';
import { hasFreshAntigravityCaller } from './caller.mjs';
import { ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING } from './client.mjs';
import { getAntigravityHosts, listAntigravityConversations, probeAntigravityHost, resolveAntigravityTarget, sendToAntigravity } from './host.mjs';

const runtimeVersion = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const baseVersion = value => (typeof value === 'string' && value ? value.split('+')[0] : null);
const runtimeBaseVersion = baseVersion(runtimeVersion);

// Provider metadata
export const id = 'antigravity';
export const displayName = 'Antigravity';
export const direction = 'to_antigravity';
export const ledgerPrefix = 'antigravity:';
export const issueSources = Object.freeze(['antigravity']);
export const maxListLimit = 100;
export const supportsCatalogCursor = false;
export const panel = Object.freeze({
  shortName: 'Antigravity',
  accent: '#4F8EF7',
  handoffTooltip: 'The bridge handed this message to the Antigravity conversation. Antigravity may queue or reject it; this is not a read receipt.',
  reasonOverrides: Object.freeze({
    route_unavailable: Object.freeze([
      'The Antigravity bridge host is unavailable.',
      'Start the Antigravity bridge host or run bridge_doctor, then refresh the list.',
      'refresh',
    ]),
  }),
});

const PANEL_LIST_BUDGET_MS = 12_000;
const SAFE_ANTIGRAVITY_CATALOG_WARNINGS = new Set([
  'Some registered Antigravity hosts did not answer; the conversation list may be incomplete.',
  ANTIGRAVITY_PARTIAL_LIST_WARNING,
  ANTIGRAVITY_STALE_LIST_WARNING,
]);

// Identity & formatting helpers
export const ledgerId = who => `antigravity:${who.conversationId}`;
export const senderEndpoint = who => ({ kind: 'antigravity', id: who.conversationId });
export const senderLabel = who => formatSenderLabel('Antigravity conversation', who.conversationId);
export const clientName = () => 'antigravity';
export const manualNoticeTarget = conversationId => `Antigravity conversation ${quoted(conversationId)}`;

export function validateHistoryId(conversationId) {
  const trimmed = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (typeof conversationId !== 'string' || !trimmed || conversationId !== trimmed || /[\r\n\0]/.test(conversationId) || trimmed.startsWith('-')) {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  try { return ownerId(trimmed); }
  catch { throw failure('Invalid Antigravity conversation ID.', 'invalid_argument'); }
}

const MAX_EPOCH_MS = 8.64e15;

function validEpochMs(value) {
  if (!Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 && truncated <= MAX_EPOCH_MS ? truncated : null;
}

function parseEpochMsOrNull(value) {
  if (typeof value === 'number') return validEpochMs(value);
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return validEpochMs(numeric);
    return validEpochMs(Date.parse(value));
  }
  return null;
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

export async function isRelevant(config, { who, application, signal } = {}) {
  const platform = config.platform ?? process.platform;
  if (who?.kind === 'antigravity' || application === 'antigravity' ||
      Boolean(readEnvLast(config.env, 'ANTIGRAVITY_LS_ADDRESS', platform)) ||
      Boolean(readEnvLast(config.env, 'ANTIGRAVITY_CONVERSATION_ID', platform)) ||
      readEnvLast(config.env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === 'antigravity' ||
      Boolean(config.antigravity)) {
    return true;
  }
  const stateDir = path.resolve(config.stateDir);
  // Live (alive PID) or malformed antigravity-host.json (ignore dead-PID leftovers after uninstall).
  const hostFile = path.join(stateDir, 'antigravity-host.json');
  let hostEntryPresent = true;
  try {
    fs.lstatSync(hostFile);
  } catch (error) {
    if (error?.code === 'ENOENT') hostEntryPresent = false;
  }
  if (hostEntryPresent) {
    try {
      const liveHosts = await getAntigravityHosts({ stateDir, signal });
      if (liveHosts.length > 0) return true;
    } catch {
      throwIfStopped(signal);
      return true;
    }
  }
  // Fresh (or malformed/unreadable) antigravity-callers/ entries (ignore expired leftovers after uninstall).
  if (hasFreshAntigravityCaller({ stateDir, signal })) return true;
  // Staged Antigravity plugin in the configured profile home (only when HOME/USERPROFILE is present in config.env).
  const readTrimmedEnv = name => {
    const value = readEnvLast(config.env, name, platform);
    return typeof value === 'string' ? value.trim() : '';
  };
  const profileHome = (platform === 'win32'
    ? [readTrimmedEnv('USERPROFILE'), readTrimmedEnv('HOME')]
    : [readTrimmedEnv('HOME'), readTrimmedEnv('USERPROFILE')]
  ).find(value => value && isLocalAbsolutePath(value, platform));
  if (profileHome) {
    try {
      const pathMod = platform === 'win32' ? path.win32 : path.posix;
      const pluginManifest = pathMod.join(profileHome, '.gemini', 'config', 'plugins', 'multi-agent-bridge', 'plugin.json');
      const stat = fs.lstatSync(pluginManifest);
      if (stat.isFile() && !stat.isSymbolicLink()) return true;
    } catch { /* absent */ }
  }
  return false;
}

// Operations
export async function list(args, context, config) {
  const limit = args.limit ?? 20;
  const res = await listAntigravityConversations({
    stateDir: config.stateDir,
    env: config.env,
    limit,
    signal: context.signal,
    antigravity: config.antigravity,
    platform: config.platform,
  });
  const issues = Array.isArray(res.issues) ? res.issues : [];
  const conversations = (res.conversations ?? []).map(({ conversation_id, title = '', status = 'unknown', project_id = '', updated_at = '' }) => ({
    id: conversation_id,
    app: 'antigravity',
    title,
    status,
    cwd: '',
    project_id,
    updated_at,
  }));
  return { app: 'antigravity', conversations, warnings: res.warnings ?? [], ...(issues.length ? { issues } : {}) };
}

export async function listPanelCatalog({ config, exchange, signal }) {
  throwIfStopped(signal);
  const platform = config.platform ?? process.platform;
  const warnings = new Set();
  const conversations = new Map();
  const hasDirect = Boolean(config.antigravity) ||
    (Boolean(readEnvLast(config.env, 'ANTIGRAVITY_LS_ADDRESS', platform)) &&
     Boolean(readEnvLast(config.env, 'ANTIGRAVITY_CSRF_TOKEN', platform)));
  let shouldQueryLive = hasDirect;
  if (!shouldQueryLive) {
    try {
      const hosts = await getAntigravityHosts({ stateDir: config.stateDir, signal });
      shouldQueryLive = hosts.length > 0;
    } catch {
      throwIfStopped(signal);
      warnings.add('Antigravity host records could not be read. Check access to the shared bridge state, then retry.');
    }
  }
  if (shouldQueryLive) {
    const sub = startCall({ cancelSignal: signal, deadlineMs: Math.min(PANEL_LIST_BUDGET_MS, remainingMs(signal)) });
    try {
      const res = await listAntigravityConversations({
        stateDir: config.stateDir,
        env: config.env,
        limit: maxListLimit,
        signal: sub.signal,
        antigravity: config.antigravity,
        platform,
      });
      for (const warning of res.warnings ?? []) {
        if (SAFE_ANTIGRAVITY_CATALOG_WARNINGS.has(warning)) warnings.add(warning);
      }
      for (const conv of res.conversations ?? []) {
        if (typeof conv?.conversation_id !== 'string' || !conv.conversation_id) continue;
        try { validateHistoryId(conv.conversation_id); } catch { continue; }
        const projectId = sanitizeSingleLine(conv.project_id, 512, '').toWellFormed();
        const status = sanitizeSingleLine(conv.status, 64, '').toWellFormed();
        conversations.set(conv.conversation_id, {
          app: id,
          session_id: conv.conversation_id,
          title: sanitizeSingleLine(conv.title, 512, '').toWellFormed(),
          cwd: '',
          ...(projectId ? { project_id: projectId } : {}),
          ...(status ? { status } : {}),
          live: !conv.archived,
          last_activity_at: parseEpochMsOrNull(conv.updated_at),
          last_contact_at: null,
        });
      }
    } catch (error) {
      throwIfStopped(signal);
      if (error?.reason === 'state_unavailable') {
        warnings.add('Antigravity host records could not be read. Check access to the shared bridge state, then retry.');
      } else if (error?.reason === 'route_unverified' || error?.code === 'BRIDGE_DEADLINE' || sub.signal.aborted) {
        warnings.add('Antigravity did not respond in time; live Antigravity conversations are temporarily unavailable.');
      } else {
        warnings.add('The Antigravity bridge host is unavailable; live Antigravity conversations are not listed.');
      }
    } finally {
      sub.dispose();
    }
  }
  if (exchange?.contacts) {
    for (const [conversationId, lastContact] of exchange.contacts) {
      const prior = conversations.get(conversationId) ?? {
        app: id,
        session_id: conversationId,
        title: '',
        cwd: '',
        live: false,
        last_activity_at: null,
        last_contact_at: null,
      };
      prior.last_contact_at = lastContact;
      conversations.set(conversationId, prior);
    }
  }
  const warningList = [...warnings];
  return {
    sessions: [...conversations.values()],
    warnings: warningList,
    publicWarnings: warningList,
    next_cursor: null,
  };
}

export function validateSend(args) {
  if (args.transport !== undefined) {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  const targetConversationId = validateHistoryId(args.target_id);
  return { to: { kind: 'antigravity', id: targetConversationId }, draftExtra: {} };
}

export async function deliver({ route, messageId, message, who, context, config, signal, senderProvider, commit = fn => fn() }) {
  const isManual = context?.manual === true;
  const remote = !isManual && config.platform === 'darwin' && who.kind === 'codex';
  const replyHint = !isManual
    ? (who.replyHint || (!remote && who.kind === 'codex' && who.transport === 'terminal' && config.platform === 'win32'
        ? 'Return transport to the sender’s Codex terminal not verified.'
        : ''))
    : '';
  const antigravityText = codexPeerContent({
    fromKind: who.kind,
    fromId: route.from.id,
    fromModel: who.dshModel,
    bridgeMessageId: messageId,
    body: message,
    remote,
    replyHint,
    manual: isManual,
  });
  // Refuse overlong or NUL-containing bodies before recordMessage reserves the ID.
  validateAntigravityMessageArgs(antigravityText, { platform: config.platform });
  const resolved = await diagSpan({
    comp: 'antigravity',
    phase: 'precheck',
    target_ref: hashRef('target', route.to.id),
  }, () => resolveAntigravityTarget({
    stateDir: config.stateDir,
    env: config.env,
    conversationId: route.to.id,
    signal,
    antigravity: config.antigravity,
    platform: config.platform,
  }));
  if (resolved.target?.isSubagent) {
    throw failure(
      'Cannot message an Antigravity subagent conversation; address its main conversation instead.',
      'target_unavailable',
      { deliveryUnknown: false },
    );
  }
  return commit(async () => {
    beforeWrite(signal);
    const sent = await sendToAntigravity({
      stateDir: config.stateDir,
      env: config.env,
      conversationId: route.to.id,
      title: isManual ? 'Manual bridge message from Codex' : `Bridge message from ${senderProvider?.displayName ?? who.kind}`,
      text: antigravityText,
      signal,
      antigravity: config.antigravity,
      preferredHost: resolved.host,
      preferredDirect: resolved.host === null && !config.antigravity?.get,
      targetStatus: resolved.target?.status,
      platform: config.platform,
    });
    const targetStatus = sent?.targetStatus ?? resolved.target?.status ?? 'unknown';
    return {
      ...sent,
      status: targetStatus === 'running' ? 'queued' : 'submitted',
      target_status: targetStatus,
    };
  });
}

export async function doctor(context, config, state = {}) {
  const { who, signal = context.signal } = state;
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const probe = await probeAntigravityHost({ stateDir: config.stateDir, env: config.env, signal, antigravity: config.antigravity, platform: config.platform });
  const agCaller = who?.kind === 'antigravity';
  const hostReason = probe.reason ?? 'route_unavailable';
  const hostStatus = probe.reachable ? 'pass'
    : hostReason === 'state_unavailable' ? 'fail'
    : (hostReason === 'route_unverified' || hostReason === 'state_busy') ? 'warning'
    : agCaller ? 'fail' : 'warning';
  const hostDetail = probe.reachable
    ? (probe.mode === 'direct'
      ? 'Antigravity Language Server is directly reachable.'
      : 'A registered Antigravity host accepts local connections and reaches the Language Server.')
    : (hostReason === 'access_denied' && /NODE_DEBUG/i.test(probe.detail ?? '')
      ? 'Antigravity requests are blocked while unsafe NODE_DEBUG or NODE_DEBUG_NATIVE tracing is active.'
      : probe.detail);
  add('antigravity_host', hostStatus, hostDetail, hostReason);
  let hostVersionMismatch = null;
  if (probe.reachable && probe.mode === 'host' && probe.hostVersion !== undefined) {
    const reportedBase = baseVersion(probe.hostVersion);
    if (reportedBase !== runtimeBaseVersion) {
      hostVersionMismatch = { reportedBase };
      add(
        'antigravity_host_version',
        'warning',
        reportedBase
          ? `A registered Antigravity host is running bridge ${reportedBase}, while this server runs ${runtimeBaseVersion}.`
          : `A registered Antigravity host did not report a bridge version (older than ${runtimeBaseVersion}).`,
        'version_mismatch',
      );
    }
  }
  add('antigravity_binary', probe.binaryAvailable ? 'pass' : (agCaller ? 'fail' : 'warning'),
    probe.binaryAvailable
      ? 'The Antigravity CLI executable (agy/agentapi) is available.'
      : 'The Antigravity CLI executable (agy/agentapi) was not found.',
    'route_unavailable');
  let diagnosis;
  if (!probe.reachable) {
    const isLsUnreachable = hostReason !== 'route_unverified' && hostReason !== 'protocol_incompatible' && hostReason !== 'access_denied' && hostReason !== 'invalid_argument' && (probe.hostState === 'ls_unreachable' || probe.hostAlive === true);
    const isExitedHost = probe.hostState === 'exited' || (Number.isInteger(probe.deadHostCount) && probe.deadHostCount > 0);
    let next_action;
    if (hostReason === 'state_unavailable') {
      next_action = 'Check the shared state directory and its saved Antigravity host records.';
    } else if (hostReason === 'state_busy') {
      next_action = 'Retry the same call.';
    } else if (hostReason === 'invalid_argument') {
      next_action = 'Set ANTIGRAVITY_LS_ADDRESS to a loopback host:port (localhost, 127.0.0.1, or [::1] without an http:// or https:// scheme) and verify ANTIGRAVITY_CSRF_TOKEN contains a valid token without whitespace or control characters, then retry bridge_doctor.';
    } else if (hostReason === 'route_unverified') {
      next_action = probe.hostState === 'non_loopback'
        ? 'Check your hosts file or local DNS settings so localhost resolves strictly to 127.0.0.1 or ::1 (or configure ANTIGRAVITY_LS_ADDRESS with 127.0.0.1 directly), then retry bridge_doctor.'
        : 'Antigravity or its bridge host appears busy under load and did not answer the health probe in time. Wait a few seconds and retry bridge_doctor (no host restart is needed unless timeouts persist).';
    } else if (hostReason === 'access_denied') {
      next_action = probe.mode === 'host'
        ? 'The registered Antigravity bridge host is alive, but its Language Server denied access (stale CSRF token/auth or unsafe NODE_DEBUG/NODE_DEBUG_NATIVE tracing). Unset NODE_DEBUG and NODE_DEBUG_NATIVE if set, stop the stale host process, and relaunch node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from a current Antigravity chat shell (or restart Antigravity App if using multi-agent-bridge-host under "sidecars" in ~/.gemini/config/config.json), then retry bridge_doctor.'
        : 'Antigravity Language Server access was denied (stale CSRF token/auth or unsafe NODE_DEBUG/NODE_DEBUG_NATIVE tracing). Unset NODE_DEBUG and NODE_DEBUG_NATIVE if set, or restart Antigravity and refresh your session environment so ANTIGRAVITY_CSRF_TOKEN is current, then retry bridge_doctor.';
    } else if (hostReason === 'protocol_incompatible') {
      next_action = probe.mode === 'direct'
        ? 'The configured Antigravity Language Server returned an incompatible protocol response (its port may have been reused by another service or this Antigravity build uses a different RPC schema). Update the multi-agent-bridge plugin, restart Antigravity to refresh ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN, and retry bridge_doctor.'
        : 'The registered Antigravity bridge host reached an endpoint that returned an incompatible protocol response (the previous Language Server port may have been reused by another service, or this Antigravity build uses a different RPC schema). Update the multi-agent-bridge plugin, stop the stale host process, and relaunch node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs from a current Antigravity chat shell (or restart Antigravity App).';
    } else if (isLsUnreachable) {
      next_action = 'The registered Antigravity bridge host is still alive, but its Language Server connection or CSRF token is stale (for example after an Antigravity or Language Server restart). Stop the stale host process and relaunch node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from a current Antigravity chat shell (or restart Antigravity App if using multi-agent-bridge-host under "sidecars" in ~/.gemini/config/config.json).';
    } else if (probe.mode === 'direct' && probe.hostState === 'direct_unreachable') {
      next_action = 'The configured Antigravity Language Server address (ANTIGRAVITY_LS_ADDRESS) is not reachable (Antigravity or its Language Server may have restarted on a new port). Restart Antigravity or refresh the session environment so ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN point to the active Language Server, then retry bridge_doctor.';
    } else if (isExitedHost) {
      next_action = 'The previously registered Antigravity bridge host exited (Antigravity or its Language Server may have restarted). Relaunch node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from a current Antigravity chat shell, or in Antigravity App ensure multi-agent-bridge-host is enabled under "sidecars" in ~/.gemini/config/config.json and restart.';
    } else {
      next_action = 'Start the Antigravity bridge host so Claude Code, Codex, OpenCode, and DeepSeek Harness can list and message Antigravity conversations: in Antigravity App, enable "sidecars": { "multi-agent-bridge-host": { "enabled": true } } in ~/.gemini/config/config.json and restart; in Antigravity IDE, App, or CLI, start node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from an Antigravity chat shell (outbound sends from Antigravity to Claude Code, Codex, OpenCode, and DeepSeek Harness still work via hooks without a host).';
    }
    diagnosis = { reason: hostReason, next_action };
  } else if (!probe.binaryAvailable) {
    diagnosis = {
      reason: 'route_unavailable',
      next_action: 'Install the Antigravity CLI (agy/agentapi) or set MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN.',
    };
  } else if (hostVersionMismatch) {
    diagnosis = {
      reason: 'version_mismatch',
      next_action: hostVersionMismatch.reportedBase
        ? 'Restart the Antigravity bridge host (or Antigravity App/IDE) so both run the same bridge version.'
        : 'Update the Antigravity plugin and restart the Antigravity bridge host (or Antigravity App/IDE).',
    };
  }
  return { checks, reachable: Boolean(probe.reachable), binaryAvailable: Boolean(probe.binaryAvailable), diagnosis };
}

// Standardized provider export
export const antigravityProvider = Object.freeze({
  id,
  displayName,
  direction,
  ledgerPrefix,
  issueSources,
  maxListLimit,
  supportsCatalogCursor,
  panel,
  ledgerId,
  senderEndpoint,
  senderLabel,
  clientName,
  manualNoticeTarget,
  validateHistoryId,
  isRelevant,
  list,
  listPanelCatalog,
  validateSend,
  deliver,
  doctor,
});

export default antigravityProvider;
