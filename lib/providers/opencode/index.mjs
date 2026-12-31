// OpenCode v2 provider facade: shared local service discovery, HTTP session queue delivery, and diagnostics.
// Implements the standard provider contract against the verified anomalyco/opencode@v2.5.0 HTTP protocol.
import fs from 'node:fs';
import path from 'node:path';
import { beforeWrite, remainingMs, startCall, throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { codexPeerContent, formatSenderLabel, quoted, sanitizeSingleLine } from '../../peer-framing.mjs';
import { findOpenCodeBinary, readEnv, resolveOpenCodeConfigDir } from './binary.mjs';
import { validateOpenCodeSessionId } from './caller.mjs';
import {
  getOpenCodeSession,
  listOpenCodeSessions,
  OPENCODE_REGISTRATION_ISSUES_WARNING,
  parseEpochMsOrNull,
  probeOpenCodeService,
  sendOpenCodePrompt,
} from './client.mjs';
import { discoverOpenCodeRegistrationsAsync, hasLiveOrDamagedRegistration, isStopError } from './service.mjs';

// Provider metadata
export const id = 'opencode';
export const displayName = 'OpenCode';
export const direction = 'to_opencode';
export const ledgerPrefix = 'opencode:';
export const issueSources = Object.freeze(['opencode']);
export const maxListLimit = 100;
export const supportsCatalogCursor = true;
export const panel = Object.freeze({
  shortName: 'OpenCode',
  accent: '#10B981',
  paginatesLive: true,
  handoffTooltip: 'The bridge queued this message in the OpenCode session inbox. OpenCode will process it on its schedule; this is not a read receipt.',
  reasonOverrides: Object.freeze({
    route_unavailable: Object.freeze([
      'The OpenCode local service is unavailable.',
      'Start OpenCode v2 or run bridge_doctor, then refresh the list.',
      'refresh',
    ]),
    protocol_incompatible: Object.freeze([
      'This OpenCode server version is not supported.',
      'Upgrade to OpenCode v2 (@opencode/cli >= 2.0), then refresh the list.',
      'refresh',
    ]),
  }),
});

const PANEL_LIST_BUDGET_MS = 8_000;
const DOCTOR_PROBE_BUDGET_MS = 6_000;
const SAFE_OPENCODE_CATALOG_WARNINGS = new Set([
  OPENCODE_REGISTRATION_ISSUES_WARNING,
]);

// Identity & formatting helpers
export const ledgerId = who => `opencode:${who.sessionId}`;
export const senderEndpoint = who => ({ kind: 'opencode', id: who.sessionId });
export const senderLabel = who => formatSenderLabel('OpenCode session', who.sessionId);
export const clientName = () => 'opencode';
export const manualNoticeTarget = sessionId => `OpenCode session ${quoted(sessionId)}`;

export function validateHistoryId(sessionId) {
  return validateOpenCodeSessionId(sessionId, { reason: 'invalid_argument' });
}

function doctorFact(detail) {
  if (typeof detail !== 'string') return detail;
  let fact = detail.trim();
  fact = fact.replace(/\.\s+(?:Start\b|Upgrade\b|Unset\b|disable\b|Restart\b|Retry\b|Check\b|Run\b|Set\b|Update\b)[\s\S]*$/i, '.');
  fact = fact.replace(/;\s*retry\b[^.]*\.?$/i, '.');
  return fact;
}

export async function isRelevant(config, { who, application, signal, platform = config?.platform ?? process.platform } = {}) {
  throwIfStopped(signal);
  const env = config.env || {};
  if (
    who?.kind === 'opencode' ||
    application === 'opencode' ||
    readEnv(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === 'opencode' ||
    Boolean(readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform)) ||
    Boolean(readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim()) ||
    Boolean(config.opencode)
  ) {
    return true;
  }

  const fallbackToOsHome = env === process.env;
  const discovered = await discoverOpenCodeRegistrationsAsync({ env, platform, fallbackToOsHome, signal });
  if (hasLiveOrDamagedRegistration(discovered)) return true;

  const configDir = resolveOpenCodeConfigDir(env, { platform, fallbackToOsHome });
  if (configDir) {
    try {
      const pathMod = platform === 'win32' ? path.win32 : path.posix;
      const stagedEntry = pathMod.join(configDir, 'multi-agent-bridge', 'scripts', 'mcp.mjs');
      const stat = fs.lstatSync(stagedEntry);
      if (stat.isFile() && !stat.isSymbolicLink()) return true;
    } catch { /* absent */ }
  }
  return false;
}

// Operations
export async function list(args, context, config) {
  const limit = args.limit ?? 20;
  const platform = config.platform ?? process.platform;
  const res = await listOpenCodeSessions({
    env: config.env,
    limit,
    collectChannels: true,
    paginate: false,
    signal: context.signal,
    opencode: config.opencode,
    platform,
    fallbackToOsHome: config.env === process.env,
  });
  const conversations = (res.conversations ?? []).map(({ id: sessionId, title = '', status = 'idle', cwd = '', project_id = '', updated_at = '' }) => ({
    id: sessionId,
    app: 'opencode',
    title,
    status,
    cwd,
    project_id,
    updated_at,
  }));
  return { app: 'opencode', conversations, warnings: res.warnings ?? [] };
}

export async function listPanelCatalog({ config, exchange, cursor, signal }) {
  throwIfStopped(signal);
  const warnings = new Set();
  const conversations = new Map();
  const fallbackToOsHome = config.env === process.env;
  const platform = config.platform ?? process.platform;

  let shouldQueryLive = cursor !== undefined ||
    Boolean(config.opencode) ||
    Boolean(readEnv(config.env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform)) ||
    Boolean(readEnv(config.env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim());

  let nextCursor = null;
  const sub = remainingMs(signal) > PANEL_LIST_BUDGET_MS
    ? startCall({ cancelSignal: signal, deadlineMs: PANEL_LIST_BUDGET_MS })
    : null;
  const listSignal = sub ? sub.signal : signal;
  try {
    let discovery;
    if (!shouldQueryLive) {
      discovery = await discoverOpenCodeRegistrationsAsync({
        env: config.env,
        platform,
        fallbackToOsHome,
        signal: listSignal,
      });
      shouldQueryLive = hasLiveOrDamagedRegistration(discovery);
    }

    if (shouldQueryLive) {
      const res = await listOpenCodeSessions({
        env: config.env,
        discovery,
        limit: maxListLimit,
        cursor,
        signal: listSignal,
        opencode: config.opencode,
        platform,
        fallbackToOsHome,
      });
      nextCursor = typeof res.nextCursor === 'string' && res.nextCursor.trim() ? res.nextCursor.trim() : null;
      for (const warning of res.warnings ?? []) {
        if (SAFE_OPENCODE_CATALOG_WARNINGS.has(warning)) warnings.add(warning);
      }
      for (const conv of res.conversations ?? []) {
        if (typeof conv?.id !== 'string' || !conv.id) continue;
        try { validateHistoryId(conv.id); } catch { continue; }
        const projectId = sanitizeSingleLine(conv.project_id, 512, '').toWellFormed();
        const status = sanitizeSingleLine(conv.status, 64, '').toWellFormed();
        const cwd = sanitizeSingleLine(conv.cwd, 4096, '', { collapseSpaces: false }).toWellFormed();
        conversations.set(conv.id, {
          app: id,
          session_id: conv.id,
          title: sanitizeSingleLine(conv.title, 512, '').toWellFormed(),
          cwd,
          ...(projectId ? { project_id: projectId } : {}),
          ...(status ? { status } : {}),
          live: true,
          last_activity_at: parseEpochMsOrNull(conv.updated_at),
          last_contact_at: exchange?.contacts?.get(conv.id) ?? null,
        });
      }
    }
  } catch (error) {
    throwIfStopped(signal);
    if (isStopError(error)) {
      if (!sub || (remainingMs(signal) < 1 && error?.code === 'BRIDGE_DEADLINE')) throw error;
      if (error?.code !== 'BRIDGE_DEADLINE' && !sub.signal.aborted) throw error;
    }
    if (cursor !== undefined && error?.reason === 'invalid_argument') throw error;
    if (error?.reason === 'access_denied') {
      warnings.add('OpenCode requests are blocked while unsafe NODE_DEBUG or NODE_DEBUG_NATIVE tracing is active.');
    } else if (error?.reason === 'protocol_incompatible') {
      warnings.add('An incompatible OpenCode server was found; upgrade to OpenCode v2 (@opencode/cli >= 2.0) to list live sessions.');
    } else if (error?.reason === 'state_unavailable') {
      warnings.add('OpenCode service registration files could not be verified; live OpenCode sessions are not listed.');
    } else if (error?.reason === 'route_unverified' || (sub && (error?.code === 'BRIDGE_DEADLINE' || sub.signal.aborted))) {
      warnings.add('OpenCode did not respond or verify credentials in time; live OpenCode sessions are temporarily unavailable.');
    } else {
      warnings.add('The OpenCode local service is unavailable; live OpenCode sessions are not listed.');
    }
  } finally {
    sub?.dispose();
  }

  if (cursor === undefined && exchange?.contacts) {
    for (const [sessionId, lastContact] of exchange.contacts) {
      const prior = conversations.get(sessionId) ?? {
        app: id,
        session_id: sessionId,
        title: '',
        cwd: '',
        live: false,
        last_activity_at: null,
        last_contact_at: null,
      };
      prior.last_contact_at = lastContact;
      conversations.set(sessionId, prior);
    }
  }

  const warningList = [...warnings];
  return {
    sessions: [...conversations.values()],
    warnings: warningList,
    publicWarnings: warningList,
    next_cursor: nextCursor,
  };
}

export function validateSend(args) {
  if (args.transport !== undefined) {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  const targetSessionId = validateOpenCodeSessionId(args.target_id, { reason: 'invalid_argument' });
  return { to: { kind: 'opencode', id: targetSessionId }, draftExtra: {} };
}

export async function deliver({ route, messageId, message, who, context, config, signal, commit = fn => fn() }) {
  const isManual = context?.manual === true;
  const fallbackToOsHome = config.env === process.env;
  const platform = config.platform ?? process.platform;
  const target = await getOpenCodeSession({
    sessionId: route.to.id,
    env: config.env,
    signal,
    opencode: config.opencode,
    platform,
    fallbackToOsHome,
  });
  if (target.isChild) {
    throw failure('Cannot message an OpenCode subagent session; address its main session instead.', 'target_unavailable');
  }
  if (target.isArchived) {
    throw failure('The selected OpenCode session is archived.', 'target_unavailable');
  }

  const remote = !isManual && platform === 'darwin' && who.kind === 'codex';
  const replyHint = !isManual
    ? (who.replyHint || (!remote && who.kind === 'codex' && who.transport === 'terminal' && platform === 'win32'
        ? 'Return transport to the sender’s Codex terminal not verified.'
        : ''))
    : '';
  const opencodeText = codexPeerContent({
    fromKind: who.kind,
    fromId: route.from.id,
    fromModel: who.dshModel,
    bridgeMessageId: messageId,
    body: message,
    remote,
    replyHint,
    manual: isManual,
  });
  const metadata = {
    bridge_source: 'multi-agent-bridge',
    bridge_message_id: messageId,
    bridge_from_app: route.from.kind,
    bridge_from_id: route.from.id,
    ...(isManual ? { bridge_manual: true } : {}),
  };

  return commit(async () => {
    beforeWrite(signal);
    return sendOpenCodePrompt({
      sessionId: route.to.id,
      expectedService: target.serviceIdentity,
      messageId,
      fromKind: route.from.kind,
      fromId: route.from.id,
      text: opencodeText,
      metadata,
      env: config.env,
      signal,
      opencode: config.opencode,
      platform,
      fallbackToOsHome,
    });
  });
}

export async function doctor(context, config, state = {}) {
  const { who, signal = context.signal } = state;
  throwIfStopped(signal);
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const platform = config.platform ?? process.platform;
  const sub = remainingMs(signal) > DOCTOR_PROBE_BUDGET_MS
    ? startCall({ cancelSignal: signal, deadlineMs: DOCTOR_PROBE_BUDGET_MS })
    : null;
  const probeSignal = sub ? sub.signal : signal;
  let probe;
  try {
    probe = await probeOpenCodeService({
      env: config.env,
      signal: probeSignal,
      opencode: config.opencode,
      platform,
      fallbackToOsHome: config.env === process.env,
    });
  } catch (error) {
    throwIfStopped(signal);
    if (!sub || (remainingMs(signal) < 1 && error?.code === 'BRIDGE_DEADLINE')) throw error;
    if (error?.code === 'BRIDGE_DEADLINE' || sub.signal.aborted) {
      probe = {
        configured: true,
        reachable: false,
        reason: 'route_unverified',
        detail: 'OpenCode local service did not respond within the diagnostic time budget.',
      };
    } else {
      throw error;
    }
  } finally {
    sub?.dispose();
  }

  const ocCaller = who?.kind === 'opencode';
  const serviceReason = probe.reason ?? 'route_unavailable';
  const serviceStatus = probe.reachable ? 'pass'
    : ['state_unavailable', 'protocol_incompatible', 'access_denied', 'invalid_argument'].includes(serviceReason) ? 'fail'
    : serviceReason === 'route_unverified' ? 'warning'
    : ocCaller ? 'fail' : 'warning';
  add(
    'opencode_service',
    serviceStatus,
    probe.reachable
      ? (probe.detail || `OpenCode v2 local service (v${probe.version ?? 'unknown'}) is reachable and verified.`)
      : (doctorFact(probe.detail) || 'OpenCode local service is unavailable.'),
    serviceReason,
  );

  const binaryAvailable = config.opencode?.binaryAvailable !== undefined
    ? Boolean(config.opencode.binaryAvailable)
    : Boolean(findOpenCodeBinary(config.env, { platform }));
  add(
    'opencode_binary',
    binaryAvailable ? 'pass' : 'warning',
    binaryAvailable
      ? 'The OpenCode CLI executable is available.'
      : 'The OpenCode CLI executable was not found in PATH or default install locations (the local HTTP service does not require CLI spawning).',
    'route_unavailable',
  );

  let diagnosis;
  if (!probe.reachable) {
    if (serviceReason === 'access_denied') {
      diagnosis = {
        reason: 'access_denied',
        next_action: 'Disable NODE_DEBUG / NODE_DEBUG_NATIVE tracing before connecting to the OpenCode local service.',
      };
    } else if (serviceReason === 'protocol_incompatible') {
      diagnosis = {
        reason: 'protocol_incompatible',
        next_action: 'Upgrade to OpenCode v2 (@opencode/cli >= 2.0) and restart OpenCode so the local service exposes /api/info and /api/session.',
      };
    } else if (serviceReason === 'invalid_argument') {
      diagnosis = {
        reason: 'invalid_argument',
        next_action: 'Set MULTI_AGENT_BRIDGE_OPENCODE_URL to a loopback http:// URL with an explicit port (for example http://127.0.0.1:4096).',
      };
    } else if (serviceReason === 'state_unavailable') {
      diagnosis = {
        reason: 'state_unavailable',
        next_action: 'Check the OpenCode state directory (~/.local/state/opencode) and service.json registration file.',
      };
    } else if (serviceReason === 'route_unverified') {
      diagnosis = {
        reason: 'route_unverified',
        next_action: 'Check OpenCode service credentials or restart OpenCode so service.json matches the running service.',
      };
    } else {
      diagnosis = {
        reason: 'route_unavailable',
        next_action: 'Start OpenCode v2 (without --standalone) so other apps can discover and message OpenCode sessions.',
      };
    }
  }

  return {
    checks,
    reachable: Boolean(probe.reachable),
    binaryAvailable,
    diagnosis,
  };
}

// Standardized provider export
export const opencodeProvider = Object.freeze({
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

export default opencodeProvider;
