// Claude Code provider facade: local session discovery, inbox delivery, and diagnostics.
// Wraps native Claude sockets and mod-receiver transports behind the standard provider contract.

import os from 'node:os';
import path from 'node:path';
import { failure } from '../../outcome.mjs';
import { collaboratorNotice, formatSenderLabel, modelHeader, quoted, sanitizeSingleLine } from '../../peer-framing.mjs';
import { listClaudeConversations, PUBLIC_CLAUDE_CATALOG_WARNINGS } from './history.mjs';
import { resolveClaudeSession, sendToClaude, verifiedClaudeSessions } from './sessions.mjs';

// Provider metadata
export const id = 'claude';
export const displayName = 'Claude Code';
export const direction = 'to_claude';
export const ledgerPrefix = 'claude:';
export const issueSources = Object.freeze(['claude']);
export const maxListLimit = 100;
export const supportsCatalogCursor = true;
export const panel = Object.freeze({
  shortName: 'Claude',
  accent: '#D97757',
  entrypointLabels: Object.freeze({
    'claude-desktop': 'Claude Desktop',
    'claude-desktop-3p': 'Claude Desktop',
    cli: 'Claude CLI',
    'sdk-cli': 'Claude CLI (print)',
    'claude-vscode': 'Claude VS Code',
  }),
  handoffTooltip: 'The bridge wrote this message to the Claude Code conversation. Claude Code may still hold or refuse it; this is not a read receipt.',
  reasonOverrides: Object.freeze({
    target_unavailable: Object.freeze([
      'The Claude Code inbox is unavailable.',
      'Check its Peer address in Claude Code, then refresh the list.',
      'refresh',
    ]),
  }),
});

const DOCTOR_INBOX_MS = 4500;
const SESSION_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

// Identity & formatting helpers
export const ledgerId = who => `claude:${who.endpoint.sessionId}`;
export const senderEndpoint = who => ({ kind: 'claude', id: who.endpoint.sessionId });
export const senderLabel = who => formatSenderLabel('Claude session', who.endpoint.sessionId);
export const clientName = who => who.endpoint.entrypoint;
export const manualNoticeTarget = sessionId => `Claude session ${quoted(sessionId)}`;

export function validateHistoryId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_UUID.test(sessionId)) {
    throw failure('An exact Claude Code session UUID is required.', 'invalid_argument');
  }
  return sessionId;
}

const DOCTOR_REPAIR_VERBS = /\b(?:retry|check|run|restart|reload|reopen|select|update|ask|open|start|upgrade|unset|disable|set)\b/i;

function doctorFact(detail, { keepInconclusive = false } = {}) {
  if (typeof detail !== 'string') return detail;
  const end = detail.indexOf('. ');
  if (end < 0) return detail;
  if (keepInconclusive) {
    const rest = detail.slice(end + 2).trim();
    if (/inconclusive\.$/i.test(rest) && !DOCTOR_REPAIR_VERBS.test(rest)) {
      return detail;
    }
  }
  return detail.slice(0, end + 1);
}

// Operations
export async function list(args, context, config) {
  const result = await verifiedClaudeSessions({
    registryDir: config.registryDir,
    signal: context.signal,
    probe: context.processProbe,
  });
  // Rows are verified inboxes only. A registration replaced by a restart is routine, not incompleteness.
  const issues = result.issues.filter(item => item.reason !== 'target_changed');
  const mapped = result.sessions.map(({ sessionId, name: title, cwd, entrypoint, status }) => ({
    id: sessionId,
    app: 'claude',
    title,
    status,
    cwd,
    entrypoint,
  }));
  const conversations = args.limit === undefined ? mapped : mapped.slice(0, args.limit);
  return { app: 'claude', conversations, warnings: [], ...(issues.length ? { issues } : {}) };
}

export function validateSend(args) {
  if (args.transport !== undefined) {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  if (typeof args.target_id !== 'string' || !args.target_id.trim()) {
    throw failure('An explicit Claude session ID is required.', 'invalid_argument');
  }
  return { to: { kind: 'claude', id: args.target_id }, draftExtra: {} };
}

export async function deliver({ route, messageId, message, who, context, config, signal, senderLabel: fromLabel, senderProvider, commit = fn => fn() }) {
  const endpoint = await resolveClaudeSession(route.to.id, {
    registryDir: config.registryDir,
    signal,
    probe: context.processProbe,
  });
  return commit(async () => {
    const source = context.manual === true ? 'User sent from Codex Desktop task'
      : who.kind === 'codex'
        ? (who.transport === 'terminal' ? 'From Codex terminal session' : 'From Codex Desktop task')
        : who.kind === 'antigravity' ? 'From Antigravity conversation'
        : `From ${senderProvider?.displayName ?? (who.kind === 'opencode' ? 'OpenCode' : who.kind)} session`;
    // A terminal/queue return path on Windows is explicit. Neither a carrier nor a matching ID
    // identifies the caller's host across SSH; do not invent a local or remote return address.
    const explicitHint = !context.manual && typeof who.replyHint === 'string' && who.replyHint.trim()
      ? sanitizeSingleLine(who.replyHint, 200, '').replace(/\.$/, '')
      : '';
    const hint = context.manual === true ? ''
      : explicitHint ? `; ${explicitHint}`
      : who.kind !== 'codex' ? ''
      : config.platform === 'darwin' ? '; reply host unverified'
      : who.transport === 'terminal' && config.platform === 'win32' ? '; reply transport unverified' : '';
    const notice = collaboratorNotice(
      `[${source} ${quoted(route.from.id)}; bridge message ${quoted(messageId)}${modelHeader(who)}${hint}]`,
      message,
      context.manual === true ? 'human' : 'peer',
    );
    return sendToClaude({
      ...endpoint,
      message: notice,
      senderName: fromLabel ?? formatSenderLabel(who.kind, route.from.id),
      stateDir: config.stateDir,
      signal,
      probe: context.processProbe,
    });
  });
}

export async function doctor(context, config, state = {}) {
  const { who, callerProbeError, signal = context.signal, budgetMs = DOCTOR_INBOX_MS } = state;
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const result = await verifiedClaudeSessions({
    registryDir: config.registryDir,
    signal,
    probe: context.processProbe,
    skipPid: callerProbeError ? context.parentPid ?? process.ppid : undefined,
    known: who?.endpoint,
    firstOnly: true,
    budgetMs,
  });
  const registryIssue = result.issues.find(item => item.reason === 'state_unavailable');
  add('claude_registry', registryIssue ? (result.candidates ? 'warning' : 'fail') : result.candidates ? 'pass' : 'fail',
    registryIssue ? 'Claude registrations could not all be read.'
      : result.candidates ? 'Claude registrations were found; inbox connectivity is checked separately.'
      : 'No eligible Claude session is registered.', registryIssue?.reason ?? 'target_unavailable');
  const inboxAvailable = result.sessions.length > 0;
  // A slow or busy inbox proves nothing about the window: the check is inconclusive, not failed.
  const slow = ['target_unverified', 'target_busy'].find(reason => result.details[reason]);
  const failed = result.issues.find(item => item.reason !== 'state_unavailable')?.reason;
  const reason = callerProbeError || slow ? 'target_unverified' : failed ?? 'target_unavailable';
  // Keep purely observational inconclusive notes ("…in time. Its availability is inconclusive."),
  // while stripping imperative repair sentences on both slow/busy warnings and definite failures.
  const observation = (slow ? doctorFact(result.details[slow], { keepInconclusive: true }) : doctorFact(result.details[failed]))
    ?.replace(/\b(?:chosen|selected) Claude\b/g, 'registered Claude');
  add('claude_inbox', inboxAvailable ? 'pass' : reason === 'target_unverified' ? 'warning' : 'fail',
    inboxAvailable ? 'A verified Claude inbox accepts local connections. No message was sent; inbound policy was not tested.'
      : observation ?? (reason === 'target_unverified' ? 'Claude inbox availability could not be verified.'
      : 'No eligible Claude inbox was verified.'), reason);
  let diagnosis;
  if (who && who.kind !== 'claude' && !inboxAvailable && !slow) {
    if (registryIssue && !result.candidates) {
      diagnosis = { reason: registryIssue.reason, next_action: 'Check read access to the Claude session registry configured for the bridge.' };
    } else if (!registryIssue && result.issues.every(issue => issue.reason === 'target_unavailable')) {
      // For a registered inbox, use the action its verifier actually observed. Distinct
      // candidates can have unrelated causes; without a target, do not choose among them.
      const next_action = !result.candidates ? 'Check the Peer address in /status from a Claude Code conversation you want to reach.'
        : result.candidates === 1 ? result.details[reason]?.slice(doctorFact(result.details[reason]).length).trim() : undefined;
      if (next_action) diagnosis = { reason, next_action };
    }
  }
  return { checks, inboxAvailable, reachable: inboxAvailable, diagnosis };
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

export async function listPanelCatalog({ config, context, ownerThreadId, exchange, cursor, signal }) {
  const claudeConfigDir = readEnvLast(config.env, 'CLAUDE_CONFIG_DIR', config.platform);
  const catalog = await listClaudeConversations({
    registryDir: config.registryDir,
    projectsDir: path.join(claudeConfigDir || path.join(os.homedir(), '.claude'), 'projects'),
    stateDir: config.stateDir,
    ownerThreadId,
    cursor,
    signal,
    probe: context?.processProbe,
    exchange,
  });
  const sessions = catalog.conversations.map(row => ({ app: id, ...row }));
  const publicWarnings = [
    ...catalog.warnings.filter(w => PUBLIC_CLAUDE_CATALOG_WARNINGS.has(w)),
    ...(catalog.next_cursor ? ['Some Claude metadata was omitted because the scan limit was reached.'] : []),
  ];
  return {
    sessions,
    warnings: catalog.warnings,
    publicWarnings,
    next_cursor: catalog.next_cursor,
  };
}

// Standardized provider export
export const claudeProvider = Object.freeze({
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
  list,
  listPanelCatalog,
  validateSend,
  deliver,
  doctor,
});

export default claudeProvider;
