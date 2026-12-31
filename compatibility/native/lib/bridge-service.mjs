import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getBridgeConversation, historyWarnings, listAllBridgeContacts } from './bridge-history.mjs';
import { checkSettlementCapacity, createSession, finishMessage, listMessages, lookupMessage, recordMessage, repairSettlement, retainSettlement } from './call-store.mjs';
import { CALL_DEADLINE_MS, deadlineOf, ensureCall, isCancelledError, linkCallSignal, remainingMs, setCallPhase, startCall, stopError, throwIfStopped, waitForSettlement } from './call-time.mjs';
import { publicDelivery } from './delivery.mjs';
import { annotateDiag, currentTraceId, diagSpan, hashRef, readRecentDoctorDiagnostics, runWithDiagContext } from './diagnostics.mjs';
import { legacyEnvironmentWarnings } from './legacy-environment.mjs';
import { manualSend, retryManualNotice } from './manual-service.mjs';
import { REASONS, errorOutcome, failure, isRetryableFailedOutcome, outcome, sendErrorText } from './outcome.mjs';
import { antigravityConversationId, hasAntigravityCallerMetadata, hasAntigravitySubagentMetadata, resolveAntigravityCaller } from './providers/antigravity/caller.mjs';
import { callerSessionId, resolveClaudeCaller } from './providers/claude/sessions.mjs';
import { publishCodexHost } from './providers/codex/host.mjs';
import { codexIdentity, codexThreadId, hasCodexCallerMetadata, shouldReportTerminalUnavailable } from './providers/codex/index.mjs';
import { dshModelId } from './providers/dsh/messages.mjs';
import { readEnv } from './providers/opencode/binary.mjs';
import { hasOpenCodeCallerMetadata, resolveOpenCodeCaller } from './providers/opencode/caller.mjs';
import { antigravityProvider, claudeProvider, codexProvider, DEFAULT_PANEL_APP, getPeerProvider, getProvider, opencodeProvider, dshProvider, panelProviderDescriptors, PEER_PROVIDER_IDS, PROVIDER_IDS, PROVIDERS } from './providers/index.mjs';
import { ensureStateDirectory, stateDirectoryPrivacyWarning, stateDirectoryWarning } from './state-directory.mjs';
import { inspectStateLocks } from './state-lock.mjs';
import { defaultStateDir, ledgerAt } from './store.mjs';

export { codexIdentity, hasCodexCallerMetadata, shouldReportTerminalUnavailable };

/** Result metadata key for the panel's full catalog; MCP hosts give `_meta` to the UI, not the model. */
export const PANEL_CATALOG = 'multi-agent-bridge/catalog';

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function settings(context) {
  const env = context.env || process.env;
  const platform = context.platform ?? process.platform;
  const registryDirOverride = readEnvLast(env, 'MULTI_AGENT_BRIDGE_REGISTRY_DIR', platform);
  const claudeConfigDir = readEnvLast(env, 'CLAUDE_CONFIG_DIR', platform);
  return {
    env,
    sshSpawn: context.sshSpawn,
    platform,
    stateDir: context.stateDir || defaultStateDir({ env, platform }),
    registryDir: context.registryDir || registryDirOverride ||
      (claudeConfigDir ? path.join(claudeConfigDir, 'sessions') : undefined),
    daemon: context.daemon,
    daemonVersion: context.daemonVersion,
    desktop: context.desktop,
    queue: context.queue,
    antigravity: context.antigravity,
    opencode: context.opencode,
  };
}

function formatQuotedApps(ids = PROVIDER_IDS) {
  const quotedIds = ids.map(id => `"${id}"`);
  if (quotedIds.length <= 1) return quotedIds[0] ?? '';
  if (quotedIds.length === 2) return `${quotedIds[0]} or ${quotedIds[1]}`;
  return `${quotedIds.slice(0, -1).join(', ')}, or ${quotedIds.at(-1)}`;
}
const invalidAppError = () => failure(`app must be ${formatQuotedApps(PROVIDER_IDS)}.`, 'invalid_argument');

// An inherited pipe or startup thread ID is a diagnostic hint only. Neither identifies the conversation.
const missingCodexContext = 'No per-call Codex task context, verified Claude Code parent, Antigravity conversation, or OpenCode session identity identifies this call. Open the bridge in the intended conversation and run the tool there.';
const codexHint = (env, platform = process.platform) =>
  !readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) &&
  Boolean(readEnvLast(env, 'CODEX_APP_TOOLS_PIPE_PATH', platform) || readEnvLast(env, 'CODEX_THREAD_ID', platform));
const ambientAntigravityHint = (env, platform = process.platform) =>
  !readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) && Boolean(
    readEnvLast(env, 'ANTIGRAVITY_CONVERSATION_ID', platform) ||
    (readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform) && readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform)),
  );
function hasExplicitAntigravityCaller(meta, env, context = {}, platform = context?.platform ?? process.platform) {
  let hasAgMeta = false;
  try { hasAgMeta = hasAntigravityCallerMetadata(meta); } catch { hasAgMeta = true; }
  return hasAgMeta || Boolean(context.antigravityClient) || readEnv(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === 'antigravity';
}
function hasExplicitOpenCodeCaller(meta, env, context = {}, platform = context?.platform ?? process.platform) {
  let hasOcMeta = false;
  try { hasOcMeta = hasOpenCodeCallerMetadata(meta); } catch { hasOcMeta = true; }
  return hasOcMeta || Boolean(context.opencodeClient) || readEnv(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === 'opencode';
}
function hasRegisteredClaudeParent(context, config) {
  return context.claudeClient === true ||
    Boolean(readEnvLast(config.env, 'CLAUDE_CODE_MESSAGING_SOCKET', config.platform)) ||
    context.callerSessionId != null ||
    callerSessionId({ registryDir: config.registryDir, parentPid: context.parentPid ?? process.ppid }) !== null;
}
function isExplicitClient(context, env, client, platform = context?.platform ?? process.platform) {
  if (context?.claudeClient === true) return false;
  if (context?.antigravityClient === true) return client === 'antigravity';
  if (context?.opencodeClient === true) return client === 'opencode';
  return readEnv(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === client;
}
// A nested MCP client can inherit its launcher's Claude messaging socket.
export function usesClaudeIdentity(context, env) {
  const platform = context?.platform ?? process.platform;
  return context.claudeClient === true || Boolean(readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) &&
    !isExplicitClient(context, env, 'antigravity', platform) && !isExplicitClient(context, env, 'opencode', platform));
}
function shouldUseAntigravityCaller(context, config, meta) {
  if (usesClaudeIdentity(context, config.env)) return false;
  if (isExplicitClient(context, config.env, 'opencode', config.platform)) return false;
  if (hasExplicitAntigravityCaller(meta, config.env, context, config.platform)) return true;
  return ambientAntigravityHint(config.env, config.platform) && !codexHint(config.env, config.platform) && !hasRegisteredClaudeParent(context, config);
}
function shouldUseOpenCodeCaller(context, config, meta) {
  if (usesClaudeIdentity(context, config.env)) return false;
  if (isExplicitClient(context, config.env, 'antigravity', config.platform)) return false;
  return hasExplicitOpenCodeCaller(meta, config.env, context, config.platform);
}

const hasReason = reason => typeof reason === 'string' && Object.hasOwn(REASONS, reason);

function callerRouting(context, config) {
  // Only the in-process DSH bundle supplies this closure. Never infer a DSH
  // identity from a model argument, environment variable, or MCP metadata.
  if (typeof context.dshCaller === 'function') return { meta: {}, isDshCaller: true };
  const meta = context.metadata || {};
  if (Object.hasOwn(meta, 'claudecode/agentId') || Object.hasOwn(meta, 'claudecode/parentToolUseId')) {
    throw failure('Only main Claude Code conversations may use bridge tools; subagent calls are refused.', 'access_denied');
  }
  const hasCodexMetadata = hasCodexCallerMetadata(meta);
  const notClaude = !usesClaudeIdentity(context, config.env);
  const explicitNonCodex = isExplicitClient(context, config.env, 'opencode', config.platform) || isExplicitClient(context, config.env, 'antigravity', config.platform);
  const allowCodexMeta = notClaude && !explicitNonCodex && hasCodexMetadata;
  const isAgCaller = notClaude && !allowCodexMeta && shouldUseAntigravityCaller(context, config, meta);
  // Another app's metadata must not mask a subagent marker. On the Antigravity route
  // the resolver checks root IDs against the identity it obtains from metadata or hooks.
  if (!isAgCaller && hasAntigravitySubagentMetadata(meta)) antigravityConversationId(meta);
  const isOcCaller = notClaude && !allowCodexMeta && !isAgCaller && shouldUseOpenCodeCaller(context, config, meta);
  return { meta, hasCodexMetadata, notClaude, allowCodexMeta, isAgCaller, isOcCaller };
}

async function identifyCaller(context, config, toolCallInfo) {
  setCallPhase(context.signal, 'caller');
  return diagSpan({ comp: 'service', phase: 'caller' }, async span => {
    const { meta, hasCodexMetadata, allowCodexMeta, isAgCaller, isOcCaller, isDshCaller } = callerRouting(context, config);
    const codexPipePath = readEnvLast(config.env, 'CODEX_APP_TOOLS_PIPE_PATH', config.platform);
    let who;
    if (isDshCaller) {
      who = { kind: 'dsh', sessionId: context.dshCaller(), dshModel: dshModelId(context.dshModel) };
    } else if (allowCodexMeta && codexPipePath) {
      who = { kind: 'codex', transport: 'desktop', ...codexIdentity(meta, { ...config.env, CODEX_APP_TOOLS_PIPE_PATH: codexPipePath }) };
    } else if (allowCodexMeta) {
      const threadId = codexThreadId(meta);
      // The host supplies identity per call. Historical originator/source fields and
      // daemon availability cannot verify which client currently owns this caller.
      who = { kind: 'codex', transport: 'terminal', threadId };
    } else if (isAgCaller) {
      who = await resolveAntigravityCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        stateDir: config.stateDir,
        toolName: toolCallInfo?.name,
        args: toolCallInfo?.args,
        receivedAt: context.receivedAt,
        signal: context.signal,
        antigravity: config.antigravity,
        antigravityClient: Boolean(context.antigravityClient),
        verify: Boolean(toolCallInfo?.verify),
        allowSessionFallback: !['send', 'list_deliveries'].includes(toolCallInfo?.name),
      });
    } else if (isOcCaller) {
      who = await resolveOpenCodeCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        signal: context.signal,
        opencode: config.opencode,
        opencodeClient: Boolean(context.opencodeClient),
        verify: Boolean(toolCallInfo?.verify),
        fallbackToOsHome: config.env === process.env,
      });
    } else {
      const endpoint = await resolveClaudeCaller({
        registryDir: config.registryDir,
        parentPid: context.parentPid ?? process.ppid,
        socketPath: readEnvLast(config.env, 'CLAUDE_CODE_MESSAGING_SOCKET', config.platform),
        signal: context.signal,
        probe: context.processProbe,
      }).catch(error => {
        if (codexHint(config.env, config.platform) && !hasCodexMetadata && ['caller_invalid', 'caller_unverified', 'identity_check_unavailable', 'state_unavailable'].includes(error.reason)) {
          throw failure(missingCodexContext, error.reason, { missingTaskContext: true });
        }
        throw error;
      });
      // A call admitted for one conversation never runs as another after the window switched (A201).
      if (context.callerSessionId === null) throw failure('Could not identify this Claude Code conversation when the request arrived. Retry the same call from the intended conversation.', 'caller_unverified');
      if (context.callerSessionId !== undefined && endpoint.sessionId !== context.callerSessionId) {
        throw failure('This Claude Code window switched to another conversation while the call was waiting. Repeat the call from the intended conversation.', 'caller_changed');
      }
      who = { kind: 'claude', endpoint };
    }
    const client = getProvider(who.kind)?.clientName?.(who);
    span.annotate({ from: who.kind, ...(client ? { client } : {}) });
    annotateDiag({ from: who.kind, ...(client ? { client } : {}) });
    return who;
  });
}

async function caller(context, config, { publish = false, toolCallInfo, expectedOwnerThreadId } = {}) {
  const who = await identifyCaller(context, config, toolCallInfo);
  if (who.kind === 'codex' && who.transport === 'desktop' && expectedOwnerThreadId !== undefined && expectedOwnerThreadId !== who.threadId) {
    throw failure('The Codex context changed. Reopen the panel in the original chat.', 'caller_changed');
  }
  // Catalog and history are read-only. Ordinary sends publish only after their replay lookup;
  // an explicit notice retry can publish here. Terminal callers have no endpoint to publish.
  if (publish && who.kind === 'codex' && who.transport === 'desktop') {
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId, skipIfFreshMs: 60_000 });
  }
  return who;
}

const sender = who => getProvider(who.kind).senderEndpoint(who);
const senderLedgerId = who => getProvider(who.kind).ledgerId(who);

function senderLedger(who, config, signal) {
  const threadId = senderLedgerId(who);
  ensureStateDirectory(config.stateDir);
  // A stable user-owned directory avoids binding a conversation's history to
  // the plugin cache or whichever project happened to launch its MCP server.
  return createSession({ stateDir: config.stateDir, threadId, cwd: config.stateDir }, signal);
}

const cleanupSleep = new Int32Array(new SharedArrayBuffer(4));
const isCleanupRetryable = error => ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code);

function cleanupProbePath(action, until) {
  for (;;) {
    try {
      action();
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      const remaining = until - performance.now();
      if (!isCleanupRetryable(error) || remaining <= 0) return;
      Atomics.wait(cleanupSleep, 0, 0, Math.min(25, Math.ceil(remaining)));
    }
  }
}

function inspectStateDirectory(stateDir) {
  const directory = path.resolve(stateDir);
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state directory');
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
    // A writable volume can still reject the exclusive hard link used by every released writer.
    // Only probe an existing state directory; nothing is created in an unselected parent.
    const probe = fs.mkdtempSync(path.join(directory, '.link-check-'));
    const file = path.join(probe, 'source'), link = path.join(probe, 'linked');
    try {
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(file, link); } catch {
        return { status: 'fail', detail: 'The state directory cannot create the hard links required for writer locks. Use a private writable local volume with hard-link support in all apps; stop all bridge sessions before moving state.' };
      }
    } finally {
      const until = performance.now() + 250;
      for (const entry of [link, file]) cleanupProbePath(() => fs.unlinkSync(entry), until);
      cleanupProbePath(() => fs.rmdirSync(probe), until);
    }
    return { status: 'pass', detail: 'The shared state directory supports reading, writing and writer locks.' };
  } catch (error) {
    if (error.code !== 'ENOENT') return { status: 'fail', detail: 'The shared state location must be a readable, writable real directory. Check its configuration and permissions.' };
  }
  let ancestor = path.dirname(directory);
  for (;;) {
    try {
      const stat = fs.lstatSync(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state parent');
      fs.accessSync(ancestor, fs.constants.R_OK | fs.constants.W_OK);
      return { status: 'warning', detail: 'The state directory does not exist yet. An ancestor is accessible; directory creation and writer locks have not been tested.' };
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(ancestor) === ancestor) {
        return { status: 'fail', detail: 'The shared state directory cannot be created under its configured parent. Check the location and permissions.' };
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

const issuesOf = checks => checks.filter(check => check.status !== 'pass')
  .map(({ name, status, reason }) => ({ check: name, status, reason: reason ?? 'internal_error' }));

// Native diagnostic prose leads with an observation, followed by any repair instructions.
function doctorFact(detail) {
  if (typeof detail !== 'string') return detail;
  const end = detail.indexOf('. ');
  const first = end >= 0 ? detail.slice(0, end + 1) : detail;
  return first.replace(/;\s*retry\b[^.]*\.?$/i, '.');
}

// Diagnostic sub-budgets: each group of checks ends inconclusive, never false, when its budget runs out.
const DOCTOR_BUDGETS = { callerMs: 20_000, claudeInboxMs: 4500, antigravityMs: 10_000, opencodeMs: 10_000 };
const DOCTOR_CHECK_NAMES = {
  codex: 'codex_context',
  claude: 'claude_inbox',
  antigravity: 'antigravity_host',
  opencode: 'opencode_service',
};

function raceDoctorSignal(promise, ...signals) {
  const active = [];
  for (const sig of signals) {
    if (sig && !active.includes(sig)) active.push(sig);
  }
  if (!active.length) return promise;
  for (const sig of active) {
    if (sig.aborted) {
      promise.catch(() => {});
      return Promise.reject(stopError(sig));
    }
  }
  const cleanups = [];
  const aborted = new Promise((_, reject) => {
    for (const sig of active) {
      const onAbort = () => reject(stopError(sig));
      sig.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener('abort', onAbort));
    }
  });
  return Promise.race([promise, aborted]).finally(() => {
    for (const cleanup of cleanups) cleanup();
    promise.catch(() => {});
  });
}

function isolatedDoctorFailure(provider, timedOut) {
  const checkName = DOCTOR_CHECK_NAMES[provider.id] ?? `${provider.id}_doctor`;
  return timedOut
    ? {
        checks: [{
          name: checkName,
          status: 'warning',
          detail: `${provider.displayName} diagnostics did not finish within the diagnostic time budget.`,
          reason: 'route_unverified',
        }],
        reachable: false,
        binaryAvailable: false,
        diagnosis: {
          reason: 'route_unverified',
          next_action: `Run bridge_doctor again when ${provider.displayName} responds.`,
        },
      }
    : {
        checks: [{
          name: checkName,
          status: 'fail',
          detail: `${provider.displayName} diagnostics failed unexpectedly.`,
          reason: 'internal_error',
        }],
        reachable: false,
        binaryAvailable: false,
        diagnosis: {
          reason: 'internal_error',
          next_action: `Run bridge_doctor again and check ${provider.displayName} availability.`,
        },
      };
}

/** Diagnose local configuration and transports, registering only verified Desktop
 * callers. Never send prompts or return credentials and local addresses.
 */
async function bridgeDoctor(context, config) {
  const signal = context.signal;
  throwIfStopped(signal);
  const budgets = context.doctorBudgets ? { ...DOCTOR_BUDGETS, ...context.doctorBudgets } : DOCTOR_BUDGETS;
  const doctorAbort = new AbortController();
  const onOuterAbort = () => doctorAbort.abort(signal.reason);
  if (signal) {
    if (signal.aborted) doctorAbort.abort(signal.reason);
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let doctorExitError;
  try {
    const checks = [];
    const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
    const supportedPlatform = ['win32', 'darwin'].includes(config.platform);
    add('platform', supportedPlatform ? 'pass' : 'fail',
      config.platform === 'win32' ? 'Claude Code, Codex, Google Antigravity, OpenCode, and DeepSeek Harness transports are supported on Windows.'
        : config.platform === 'darwin' ? 'macOS uses Claude Unix inboxes, Google Antigravity loopback hosts, OpenCode local services, and an operator-configured Codex SSH host.'
        : 'Multi-Agent Bridge transports and process identity verification are supported on Windows and macOS.', 'setup_incomplete');
    const state = inspectStateDirectory(config.stateDir);
    checks.push({ name: 'state_directory', ...state, ...(state.status === 'pass' ? {}
      : { reason: state.status === 'fail' ? 'state_unavailable' : 'setup_incomplete' }) });
    // The ACL probe picks its directory now but waits for a PowerShell child, so it runs beside the
    // other checks and keeps its place in the report.
    const privacyAt = checks.length;
    const privacy = state.status === 'fail' ? Promise.resolve()
      : stateDirectoryPrivacyWarning(config.stateDir, { signal: doctorAbort.signal }).catch(error => { throwIfStopped(signal); throw error; });
    privacy.catch(() => {});
    const migrationWarning = stateDirectoryWarning(config.stateDir);
    if (migrationWarning) add('state_migration', 'warning', migrationWarning, 'setup_incomplete');
    for (const warning of legacyEnvironmentWarnings(config.env)) add('legacy_environment', 'warning', warning, 'setup_incomplete');
    const doctorMeta = context.metadata || {};
    const explicitOcClient = isExplicitClient(context, config.env, 'opencode', config.platform);
    const explicitAgClient = isExplicitClient(context, config.env, 'antigravity', config.platform);
    const codexPipePath = readEnvLast(config.env, 'CODEX_APP_TOOLS_PIPE_PATH', config.platform);
    let application = typeof context.dshCaller === 'function' ? 'dsh'
      : usesClaudeIdentity(context, config.env) ? 'claude'
      : explicitOcClient ? 'opencode'
      : explicitAgClient ? 'antigravity'
      : (codexPipePath && hasCodexCallerMetadata(doctorMeta)) ? 'codex'
      : shouldUseOpenCodeCaller(context, config, doctorMeta) ? 'opencode'
      : shouldUseAntigravityCaller(context, config, doctorMeta) ? 'antigravity'
      : codexPipePath ? 'codex' : 'unknown';
    const beginDoctorBudget = budgetMs => {
      throwIfStopped(signal);
      const parentDeadline = deadlineOf(signal);
      const rem = remainingMs(signal);
      const boundedMs = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : Infinity;
      let sub = null;
      if (Number.isFinite(boundedMs) && boundedMs < rem) {
        const candidate = startCall({ cancelSignal: signal, deadlineMs: boundedMs });
        if (parentDeadline !== undefined && candidate.deadline >= parentDeadline) {
          candidate.dispose();
        } else {
          sub = candidate;
        }
      }
      if (!sub) {
        const linked = linkCallSignal(signal, doctorAbort.signal);
        return {
          signal: linked.signal,
          hasSubBudget: false,
          subTimedOut: () => false,
          dispose() {
            linked.dispose();
          },
        };
      }
      const onDoctorAbort = () => sub.cancel(doctorAbort.signal.reason);
      if (doctorAbort.signal.aborted) onDoctorAbort();
      else doctorAbort.signal.addEventListener('abort', onDoctorAbort, { once: true });
      return {
        signal: sub.signal,
        hasSubBudget: true,
        subTimedOut: () => sub.signal.aborted && !doctorAbort.signal.aborted,
        dispose() {
          doctorAbort.signal.removeEventListener('abort', onDoctorAbort);
          sub.dispose();
        },
      };
    };
    let who;
    let callerProbeError;
    let callerDiagnosis;
    setCallPhase(signal, 'caller');
    const callerBudget = beginDoctorBudget(budgets.callerMs);
    try {
      who = await raceDoctorSignal(
        identifyCaller({ ...context, signal: callerBudget.signal }, config, { name: 'bridge_doctor', args: {}, verify: false }),
        callerBudget.signal,
        doctorAbort.signal,
      );
      throwIfStopped(signal);
      application = who.kind;
      add('caller', 'pass', 'The calling conversation has a verified runtime identity.');
    } catch (error) {
      throwIfStopped(signal);
      if (doctorAbort.signal.aborted) throw error?.code === 'BRIDGE_DEADLINE' ? error : stopError(doctorAbort.signal);
      if (!callerBudget.hasSubBudget && error?.code === 'BRIDGE_DEADLINE') throw error;
      if (error.reason === 'caller_unverified' || (callerBudget.hasSubBudget && (error.code === 'BRIDGE_DEADLINE' || callerBudget.subTimedOut()))) {
        if (error.application) application = error.application;
        const ambiguous = codexHint(config.env, config.platform) && !hasCodexCallerMetadata(context.metadata) && application !== 'opencode' && application !== 'antigravity';
        if (!ambiguous && !error.application && application !== 'antigravity' && application !== 'opencode') application = 'claude';
        callerProbeError = error.reason === 'caller_unverified' ? error
          : failure(ambiguous ? missingCodexContext
            : application === 'antigravity'
              ? 'Could not verify this Antigravity conversation within the diagnostic time budget. Retry the same call.'
            : application === 'opencode'
              ? 'Could not verify this OpenCode session within the diagnostic time budget. Retry the same call.'
              : 'Could not verify this Claude Code conversation within the diagnostic time budget. Retry the same call.', 'caller_unverified');
        add('caller', 'warning', callerProbeError.message, 'caller_unverified');
        callerDiagnosis = { reason: 'caller_unverified', next_action: 'Run bridge_doctor again from the same conversation when it responds.' };
      } else {
        if (error.application) application = error.application;
        const specific = error.missingTaskContext || ['access_denied', 'caller_invalid', 'caller_changed', 'identity_check_unavailable', 'protocol_incompatible', 'invalid_argument'].includes(error.reason);
        add('caller', 'fail', specific ? error.message : application === 'unknown'
          ? 'No caller identity is available. Run this tool from the intended Claude Code, Codex, Antigravity, or OpenCode conversation.'
          : application === 'codex'
          ? 'This call has no valid Codex task context. Run the tool from an open Codex task with the bridge enabled.'
          : application === 'antigravity'
          ? 'The calling Antigravity conversation could not be verified. Check Antigravity hooks or conversation metadata.'
          : application === 'opencode'
          ? 'The calling OpenCode session could not be verified. Run this tool from an OpenCode v2 conversation.'
          : 'The direct Claude parent session could not be verified. Open the bridge in the intended Claude Code session.',
        hasReason(error.reason) ? error.reason : 'caller_invalid');
        const next_action = error.missingTaskContext ? 'Run bridge_doctor from the intended open conversation with the bridge enabled.' : {
          caller_invalid: 'Run bridge_doctor from the intended open conversation with the bridge enabled.',
          caller_changed: 'Run bridge_doctor from the conversation you intended to use.',
          identity_check_unavailable: 'Check that the bridge can read the Claude Code process identity on this system.',
          invalid_argument: application === 'opencode'
            ? 'Set MULTI_AGENT_BRIDGE_OPENCODE_URL to a loopback http:// URL with an explicit port (for example http://127.0.0.1:4096).'
            : undefined,
          protocol_incompatible: application === 'opencode'
            ? 'Upgrade to OpenCode v2 (@opencode/cli >= 2.0) and restart OpenCode so the local service exposes /api/info and /api/session.'
            : undefined,
          state_unavailable: application === 'antigravity'
            ? 'Check read access to the shared state directory and Antigravity caller correlation store.'
            : application === 'opencode'
            ? 'Check read access to the OpenCode state directory and service.json.'
            : 'Check read access to the Claude session registry configured for the bridge.',
        }[error.reason];
        if (typeof next_action === 'string') callerDiagnosis = { reason: error.reason, next_action };
      }
    } finally {
      callerBudget.dispose();
    }
    throwIfStopped(signal);
    setCallPhase(signal, 'precheck');
    let stateDiagnosis = state.status === 'fail'
      ? { reason: 'state_unavailable', next_action: 'Check the configured state directory’s location, write access and hard-link support.' }
      : undefined;
    const desktopCaller = who?.kind === 'codex' && who.transport === 'desktop';
    if (state.status === 'pass') {
      const locations = [['host_lock', config.stateDir], ['order_lock', path.join(config.stateDir, 'order')]];
      if (who) {
        const owner = ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) });
        locations.push(['sender_lock', owner.dir]);
        if (who.kind === 'codex') {
          const manualOwnerDir = path.join(config.stateDir, 'manual', owner.key);
          locations.push(['manual_lock', manualOwnerDir]);
          for (const peerId of PEER_PROVIDER_IDS) {
            if (peerId === DEFAULT_PANEL_APP) continue;
            locations.push([`manual_lock_${peerId}`, path.join(manualOwnerDir, peerId)]);
          }
        }
      }
      for (const [name, directory] of locations) {
        const issue = await inspectStateLocks(directory, { signal });
        if (!issue) continue;
        const outbound = name === 'host_lock' ? desktopCaller : who && !name.startsWith('manual_lock');
        add(name, issue.status, outbound ? issue.detail : doctorFact(issue.detail), 'state_unavailable');
        if (outbound && issue.status === 'fail') stateDiagnosis ??= {
          reason: 'state_unavailable', next_action: 'Consult docs/REFERENCE.md’s shared-state lock recovery guidance before sending.',
        };
      }
    }
    let registrationError;
    if (state.status !== 'fail' && desktopCaller) {
      try { await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId }); }
      catch (error) {
        throwIfStopped(signal);
        registrationError = error;
        const busy = error.reason === 'state_busy' || error.code === 'HOST_CHANGED';
        add('codex_registration', busy ? 'warning' : 'fail', 'The verified Codex Desktop task could not be registered.', busy ? 'state_busy' : 'state_unavailable');
      }
    }
    setCallPhase(signal, 'route');
    const runProviderDoctor = async (provider, { deadlineMs, checkRelevant, runDoctor }) => {
      throwIfStopped(signal);
      const subBudget = beginDoctorBudget(deadlineMs);
      const runSignal = subBudget.signal;
      try {
        if (checkRelevant) {
          const relevant = await raceDoctorSignal(
            Promise.resolve().then(() => checkRelevant(runSignal)),
            runSignal,
            doctorAbort.signal,
          );
          throwIfStopped(signal);
          if (!relevant) return null;
        }
        const report = await diagSpan(
          { comp: 'service', phase: 'doctor_check', app: provider.id },
          () => raceDoctorSignal(Promise.resolve().then(() => runDoctor(runSignal)), runSignal, doctorAbort.signal),
        );
        throwIfStopped(signal);
        return report;
      } catch (error) {
        throwIfStopped(signal);
        if (doctorAbort.signal.aborted) throw error?.code === 'BRIDGE_DEADLINE' ? error : stopError(doctorAbort.signal);
        if (!subBudget.hasSubBudget && error?.code === 'BRIDGE_DEADLINE') throw error;
        const timedOut = subBudget.subTimedOut() || error?.code === 'BRIDGE_DEADLINE' || isCancelledError(error);
        return isolatedDoctorFailure(provider, timedOut);
      } finally {
        subBudget.dispose();
      }
    };
    const [permissions, codex, claude, antigravity, opencode, dsh] = await Promise.all([
      privacy,
      runProviderDoctor(codexProvider, {
        deadlineMs: budgets.codexMs ?? CALL_DEADLINE_MS,
        runDoctor: subSignal => codexProvider.doctor(context, config, { who, signal: subSignal }),
      }),
      runProviderDoctor(claudeProvider, {
        deadlineMs: budgets.claudeMs ?? CALL_DEADLINE_MS,
        runDoctor: subSignal => claudeProvider.doctor(context, config, {
          who,
          callerProbeError: application === 'claude' ? callerProbeError : undefined,
          signal: subSignal,
          budgetMs: budgets.claudeInboxMs,
        }),
      }),
      runProviderDoctor(antigravityProvider, {
        deadlineMs: budgets.antigravityMs,
        checkRelevant: subSignal => antigravityProvider.isRelevant(config, { who, application, signal: subSignal }),
        runDoctor: subSignal => antigravityProvider.doctor(context, config, { who, signal: subSignal }),
      }),
      runProviderDoctor(opencodeProvider, {
        deadlineMs: budgets.opencodeMs,
        checkRelevant: subSignal => opencodeProvider.isRelevant(config, { who, application, signal: subSignal, platform: config.platform }),
        runDoctor: subSignal => opencodeProvider.doctor(context, config, { who, signal: subSignal }),
      }),
      runProviderDoctor(dshProvider, {
        deadlineMs: 6000,
        checkRelevant: () => dshProvider.isRelevant(config, { who, application }),
        runDoctor: subSignal => dshProvider.doctor(context, config, { dshSender: who ? sender(who) : undefined, signal: subSignal }),
      }),
    ]);
    throwIfStopped(signal);
    if (registrationError && (registrationError.reason === 'state_unavailable' ||
        ['EACCES', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(registrationError.code) ||
        codex.checks.some(check => check.name === 'codex_registry' && check.reason === 'state_unavailable'))) {
      stateDiagnosis ??= { reason: 'state_unavailable', next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' };
    }
    if (permissions) checks.splice(privacyAt, 0, { name: 'state_permissions', status: 'warning', detail: permissions, reason: 'setup_incomplete' });
    const providerStatus = [
      { id: 'codex', report: codex, ready: Boolean(codex.reachable) },
      { id: 'claude', report: claude, ready: Boolean(claude.reachable) },
      ...(antigravity ? [{ id: 'antigravity', report: antigravity, ready: Boolean(antigravity.reachable) && Boolean(antigravity.binaryAvailable) }] : []),
      ...(opencode ? [{ id: 'opencode', report: opencode, ready: Boolean(opencode.reachable) }] : []),
      ...(dsh ? [{ id: 'dsh', report: dsh, ready: Boolean(dsh.reachable) }] : []),
    ];
    const byId = Object.fromEntries(providerStatus.map(entry => [entry.id, entry]));
    const downgradePeer = peerChecks => peerChecks.map(check => (
      check.status === 'fail' && check.reason !== 'state_unavailable' ? { ...check, status: 'warning' } : check
    ));
    for (const entry of providerStatus) {
      const anotherPeerReady = who
        ? providerStatus.some(other => other.id !== who.kind && other.id !== entry.id && other.ready)
        : false;
      const shouldDowngrade = Boolean(who && who.kind !== entry.id && !entry.ready && anotherPeerReady);
      checks.push(...(shouldDowngrade ? downgradePeer(entry.report.checks) : entry.report.checks));
    }
    const codexUnused = !codex.checks.some(c => c.name === 'codex_registry' && c.status === 'pass') &&
      !['protocol_incompatible', 'state_unavailable', 'route_unverified', 'internal_error'].includes(codex.diagnosis?.reason);
    const claudeUnused = claude.checks.some(c => c.name === 'claude_registry' && c.status === 'fail' && c.reason === 'target_unavailable');
    const anyOtherPeerReady = who
      ? providerStatus.some(entry => entry.id !== who.kind && entry.ready)
      : false;
    let outboundDiagnosis;
    if (who && !anyOtherPeerReady) {
      if (who.kind === 'claude') {
        const altDiag = antigravity?.diagnosis ?? opencode?.diagnosis ?? dsh?.diagnosis;
        outboundDiagnosis = (altDiag && (!codex.diagnosis || codexUnused))
          ? altDiag
          : (codex.diagnosis ?? altDiag);
      } else if (who.kind === 'codex') {
        const altDiag = antigravity?.diagnosis ?? opencode?.diagnosis ?? dsh?.diagnosis;
        outboundDiagnosis = (altDiag && (!claude.diagnosis || claudeUnused))
          ? altDiag
          : (claude.diagnosis ?? altDiag);
      } else {
        const ownDiag = byId[who.kind]?.report?.diagnosis;
        if (ownDiag) {
          outboundDiagnosis = ownDiag;
        } else {
          // DSH is a separately enabled bundle. Starting a conversation alone
          // cannot create a route when the bundle has never been activated.
          const peerNames = PROVIDER_IDS.filter(id => id !== who.kind && (id !== 'dsh' || dsh))
            .map(id => PROVIDERS[id].displayName);
          const peerList = peerNames.length <= 1 ? peerNames[0] : `${peerNames.slice(0, -1).join(', ')}, or ${peerNames.at(-1)}`;
          const otherAltDiag = [antigravity, opencode, dsh].find(peer => peer?.diagnosis)?.diagnosis;
          outboundDiagnosis = (!codexUnused && codex.diagnosis)
            || (!claudeUnused && claude.diagnosis)
            || otherAltDiag
            || { reason: 'route_unavailable', next_action: `Start a live ${peerList} conversation so ${PROVIDERS[who.kind].displayName} has a reachable peer.` };
        }
      }
    } else if (who && !byId[who.kind]?.ready && byId[who.kind]?.report?.diagnosis) {
      outboundDiagnosis = byId[who.kind].report.diagnosis;
    }
    const diagnosis = stateDiagnosis ?? callerDiagnosis ?? outboundDiagnosis;
    // Symmetric N-app readiness: each caller needs its own side plus at least one reachable peer.
    const ownReady = who ? Boolean(byId[who.kind]?.ready) : false;
    const ready = !who || registrationError || !checks.every(check => check.status !== 'fail')
      ? false
      : ownReady && anyOtherPeerReady;
    const client = who ? getProvider(who.kind).clientName(who) : 'unknown';
    const recentDiagnostics = state.status === 'pass'
      ? readRecentDoctorDiagnostics({ stateDir: config.stateDir, env: config.env })
      : [];
    return {
      application,
      ready,
      checks: checks.map(({ reason, ...check }) => check),
      issues: issuesOf(checks),
      ...(diagnosis ? { diagnosis } : {}),
      ...(context.pluginUpdate ? { client } : {}),
      ...(recentDiagnostics.length > 0 ? { recent_diagnostics: recentDiagnostics } : {}),
    };
  } catch (error) {
    doctorExitError = error;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
    if (!doctorAbort.signal.aborted) {
      let abortReason;
      try { throwIfStopped(signal); } catch (err) { abortReason = err; }
      if (!abortReason && (doctorExitError?.code === 'BRIDGE_DEADLINE' || isCancelledError(doctorExitError))) {
        abortReason = doctorExitError;
      }
      doctorAbort.abort(abortReason);
    }
  }
}

/** Errors a transport adapter raised without naming a reason, classified by their typed fields. */
function transportReason(error, signal, provider) {
  if (hasReason(error.reason)) return error.reason;
  if (signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY') return 'server_busy';
  if (error.code === 'BRIDGE_DEADLINE') return 'deadline';
  // An adapter's own abort error does not say whether the client cancelled or the deadline passed.
  if (isCancelledError(error)) return signal?.reason?.code === 'BRIDGE_DEADLINE' ? 'deadline' : 'cancelled';
  const classified = provider?.classifyError?.(error);
  if (classified) return classified;
  // A JSON-RPC refusal that the adapter proved happened before acceptance.
  if (typeof error.code === 'number' || error.rpcCode !== undefined) return 'request_rejected';
  return 'internal_error';
}

const explicitRouteAdvice = 'Confirm with the user whether the session is open in Desktop or CLI. Send on that explicit transport with a new message_id, without the retry flag.';

/** The answer for an exact earlier attempt with this message_id; only a submitted one is a result. */
function replay(record) {
  if (record.status === 'submitted') return { delivery: publicDelivery(record), outcome: outcome('already_submitted', { record }) };
  if (record.status === 'failed' && hasReason(record.reason) && REASONS[record.reason].delivered === false) {
    const out = outcome(record.reason, { record });
    if (REASONS[record.reason].retry === 'inspect') {
      throw failure(
        'No new send was made. Check the receiving conversation and list_deliveries before sending again, and do not reuse this message_id.',
        record.reason,
        { outcome: out },
      );
    }
    const repair = record.retry === 'new_id' ? explicitRouteAdvice : record.reason === 'queued_message_too_long' ? 'Shorten the message and use a new ID.' : 'To retry after fixing the cause, use retry_failed: true with the original ID, route and text.';
    throw failure(`No new send was made. This ID has a recorded no-write failure. ${repair}`, record.reason, { outcome: out });
  }
  const [text, reason] = record.status === 'sending'
    ? ['No new send was made: the first attempt with this message_id is still in progress. Let it finish, then check list_deliveries.', 'in_flight']
    : record.status === 'uncertain'
    ? ['No new send was made: this message_id has uncertain delivery, so the first attempt may have arrived. Check the receiving conversation and list_deliveries before sending again.', 'prior_uncertain']
    : ['No new send was made: this message_id has a failed attempt that an earlier bridge version recorded without its cause. It may have arrived even if it is not visible yet. Check the receiving conversation and list_deliveries.', 'prior_failed'];
  throw Object.assign(new Error(text), { reason, outcome: outcome(reason, { record }) });
}

async function listConversations(args, context, config) {
  const provider = getProvider(args.app);
  if (!provider) throw invalidAppError();
  annotateDiag({ app: args.app });
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > provider.maxListLimit)) {
    throw failure(`limit must be an integer from 1 to ${provider.maxListLimit}${args.app === 'codex' ? ' for codex' : ''}.`, 'invalid_argument');
  }
  const { meta, notClaude, allowCodexMeta, isAgCaller, isOcCaller } = callerRouting(context, config);
  setCallPhase(context.signal, 'caller');
  // A DSH host may expose a different catalog to each peer. Resolve the
  // caller just once, before consuming any application-specific hook record.
  if (provider.id === 'dsh') {
    const who = await caller(context, config, { publish: false, toolCallInfo: { name: 'list_conversations', args, verify: false } });
    setCallPhase(context.signal, 'route');
    return provider.list(args, { ...context, dshSender: sender(who) }, config);
  }
  // Best-effort consume a matching Antigravity PreToolUse entry so it doesn't linger,
  // without failing read-only listings of another app when caller identity isn't needed.
  if (isAgCaller) {
    try {
      await resolveAntigravityCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        stateDir: config.stateDir,
        toolName: 'list_conversations',
        args,
        receivedAt: context.receivedAt,
        signal: context.signal,
        antigravity: config.antigravity,
        antigravityClient: Boolean(context.antigravityClient),
        verify: false,
        allowSessionFallback: false,
      });
    } catch (error) {
      throwIfStopped(context.signal);
      if (!error?.unidentified) throw error;
    }
  }
  if (isOcCaller) {
    await resolveOpenCodeCaller({
      metadata: meta,
      env: config.env,
      platform: config.platform,
      signal: context.signal,
      opencode: config.opencode,
      opencodeClient: Boolean(context.opencodeClient),
      verify: false,
      fallbackToOsHome: config.env === process.env,
    });
  }
  const needsCodexCaller = provider.listRequiresCaller && notClaude && !isAgCaller && !isOcCaller && (allowCodexMeta || codexHint(config.env, config.platform));
  const who = needsCodexCaller
    ? await caller(context, config, { publish: false, toolCallInfo: { name: 'list_conversations', args, verify: false } })
    : undefined;
  setCallPhase(context.signal, 'route');
  const result = await provider.list(args, who ? { ...context, who } : context, config);
  const diagCounts = result?.[Symbol.for('multi-agent-bridge.diagListCounts')];
  annotateDiag({
    app: args.app,
    counts: {
      returned: Array.isArray(result?.conversations) ? result.conversations.length : 0,
      warnings: diagCounts?.warnings ?? (Array.isArray(result?.warnings) ? result.warnings.length : 0),
      issues: diagCounts?.issues ?? (Array.isArray(result?.issues) ? result.issues.length : 0),
    },
  });
  return result;
}

async function sendMessage(args, context, config, who) {
  const signal = context.signal;
  const provider = getProvider(args.app);
  if (!provider) throw invalidAppError();
  if (args.transport !== undefined && args.app !== 'codex') {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  if (who.kind === args.app) {
    throw failure(`Cannot send to the same application (${args.app}); choose a different target app.`, 'wrong_tool');
  }
  // Refuse malformed UTF-16 before a preflight, shadow or child CLI could reinterpret it as U+FFFD.
  if (typeof args.message !== 'string' || !args.message.isWellFormed()) throw failure('Message text must be valid Unicode. Correct it before sending.', 'invalid_argument');
  const target = provider.validateSend(args, context, config);
  const senderProvider = getProvider(who.kind);
  const route = { from: senderProvider.senderEndpoint(who), to: target.to };
  const draft = { direction: provider.direction, message: args.message, route, manual: context.manual === true, ...target.draftExtra };
  const targetRef = hashRef('target', target.to.id);
  const initialMsgRef = typeof args.message_id === 'string' ? hashRef('msg', args.message_id) : undefined;
  annotateDiag({
    app: args.app,
    from: who.kind,
    ...(args.transport ? { transport: args.transport } : {}),
    ...(targetRef ? { target_ref: targetRef } : {}),
    ...(initialMsgRef ? { msg_ref: initialMsgRef } : {}),
  });
  // One read answers an exact earlier attempt before any recipient check: its result does not depend on
  // whether the recipient is still open (C01, A06), reading it writes nothing (D04), and the same read
  // finds the sender's ledger for the reservation below (O04).
  setCallPhase(signal, 'lookup');
  const lookupState = await diagSpan({ comp: 'service', phase: 'lookup' }, async span => {
    const lookup = await lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: args.message_id, ...draft }, { signal });
    const prior = await repairSettlement(lookup.session, lookup.prior, signal);
    const retryFailed = args.retry_failed === true && typeof args.message_id === 'string';
    if (args.retry_failed === true && !prior) throw failure('Retry requires an existing explicit message_id with a recorded no-write failure on this route. No new send was made.', 'invalid_argument');
    const priorRetryable = Boolean(prior?.retryable && isRetryableFailedOutcome(prior.reason, prior.retry));
    if (prior && retryFailed && priorRetryable && prior.requestedTransport !== draft.requestedTransport) {
      if (prior.requestedTransport === undefined) {
        throw failure(
          'No new send was made. This message_id was recorded without a bound transport. Retrying requires a fresh message_id without retry_failed.',
          'invalid_argument',
          { record: prior, outcome: outcome('invalid_argument', { record: prior, retry: 'new_id' }) },
        );
      }
      throw failure(
        `No new send was made. This message_id is bound to transport "${prior.requestedTransport}". Switching transport requires a fresh message_id without retry_failed.`,
        'invalid_argument',
        { record: prior },
      );
    }
    if (prior && !(retryFailed && priorRetryable && prior.requestedTransport === draft.requestedTransport)) {
      span.annotate({ detail: 'replay' });
      if (prior.interrupted) {
        let current;
        try { current = await recordMessage(lookup.session, { id: args.message_id, ...draft, expectedAttempt: prior.attemptId, reconcileOnly: true }, { signal }); } catch { /* remain inspect-only */ }
        if (current) return { replayed: true, result: replay(current.message) };
      }
      return { replayed: true, result: replay(prior) };
    }
    return { replayed: false, lookup, prior, retryFailed };
  });
  if (lookupState.replayed) return lookupState.result;
  const { lookup, prior, retryFailed } = lookupState;
  if (who.kind === 'codex' && who.transport === 'desktop') {
    setCallPhase(signal, 'precheck');
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId, skipIfFreshMs: 60_000 });
  }
  const messageId = args.message_id ?? crypto.randomUUID();
  const msgRef = hashRef('msg', messageId);
  if (msgRef) annotateDiag({ msg_ref: msgRef });
  setCallPhase(signal, 'route');
  return provider.deliver({
    target,
    route,
    messageId,
    message: args.message,
    who,
    context,
    config,
    signal,
    senderLabel: senderProvider.senderLabel(who),
    senderProvider,
    async commit(dispatch) {
      setCallPhase(signal, 'reserve');
      const reserveResult = await diagSpan({
        comp: 'service',
        phase: 'reserve',
        ...(msgRef ? { msg_ref: msgRef } : {}),
        ...(targetRef ? { target_ref: targetRef } : {}),
      }, async span => {
        throwIfStopped(signal);
        checkSettlementCapacity();
        const session = lookup.session ?? await senderLedger(who, config, signal);
        throwIfStopped(signal);
        // The lookup above has just read this ledger, so the reservation goes straight to its lock.
        const reserved = await recordMessage(session, { id: messageId, ...draft, retryFailed, expectedAttempt: prior?.attemptId }, { signal });
        if (!reserved.created) {
          span.annotate({ detail: 'replay' });
          return { replayed: true, result: replay(reserved.message) };
        }
        return { replayed: false, session, reserved };
      });
      if (reserveResult.replayed) return reserveResult.result;
      const { session, reserved } = reserveResult;
      const record = status => ({ id: messageId, status });
      let receipt;
      try {
        setCallPhase(signal, 'dispatch');
        receipt = await diagSpan({ comp: 'service', phase: 'dispatch' }, async () => {
          throwIfStopped(signal);
          return dispatch();
        });
      } catch (error) {
        // Only a proven non-delivery is failed; anything that may have written stays uncertain.
        const reason = error.deliveryUnknown === true ? 'delivery_unconfirmed' : transportReason(error, signal, provider);
        const status = hasReason(reason) && REASONS[reason].delivered === false ? 'failed' : 'uncertain';
        let saved = true;
        const terminal = { status, route, attemptId: reserved.message.attemptId, error: error.message, ...(status === 'failed' ? { reason, ...(error.retry === 'new_id' ? { retry: 'new_id' } : {}) } : {}) };
        setCallPhase(signal, 'settle');
        await diagSpan({ comp: 'service', phase: 'settle' }, async span => {
          try { await waitForSettlement(finishMessage(session, messageId, terminal), signal); }
          catch {
            saved = false;
            span.annotate({ ok: false, lvl: 'warn', detail: 'settlement_deferred' });
            retainSettlement(session, reserved.message, terminal);
          }
        });
        // The record is still reserved until a disk-only repair. Do not suggest bypassing that repair.
        error.outcome = outcome(reason, { record: record(saved ? status : 'sending'), retry: !saved && status === 'failed' ? 'inspect' : terminal.retry });
        if (reason === 'queued_message_too_long' && saved) error.message += ' This ID is already reserved for the original text; use a new ID for the shorter message.';
        if (!saved) error.message = (terminal.retry === 'new_id' ? 'No message was sent. Inspect the original ID with list_deliveries before considering a route change.' : error.message) + ' The outcome could not be saved in the delivery record.';
        throw error;
      }
      setCallPhase(signal, 'settle');
      return diagSpan({ comp: 'service', phase: 'settle' }, async span => {
        try {
          const settled = await waitForSettlement(finishMessage(session, messageId, { status: 'submitted', route, attemptId: reserved.message.attemptId, ...(receipt ? { receipt } : {}) }), signal);
          return { delivery: publicDelivery(settled), outcome: outcome('submitted', { record: settled }) };
        } catch {
          // A rename can have committed before lock or temp cleanup failed. Return the authoritative
          // submission if it is readable; otherwise never claim a stale record state we have not seen.
          let saved;
          try { saved = (await waitForSettlement(lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: messageId, ...draft }, { signal }), signal)).prior; } catch {}
          if (saved?.status === 'submitted') return { delivery: publicDelivery(saved), outcome: outcome('submitted', { record: saved }) };
          retainSettlement(session, reserved.message, { status: 'submitted', route, ...(receipt ? { receipt } : {}) });
          span.annotate({ detail: 'settlement_failed' });
          // The transport took the message; only its record is missing or stale (R01).
          throw Object.assign(new Error('The message was submitted, but its delivery record could not be saved. Do not send it again; list_deliveries may show it as sending or uncertain.'),
            { reason: 'settlement_failed', outcome: outcome('settlement_failed', { record: saved }) });
        }
      });
    },
  });
}

const SEND_TOOLS = new Set(['send', 'panel_send']);
const inFlightPanelScans = new Map();
// The key exists only while a scan is in flight. It includes the authentication
// context and must never be logged or sent with the results.
const PANEL_SCAN_ENV_KEYS = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_APP_DATA_DIR',
  'MULTI_AGENT_BRIDGE_OPENCODE_URL',
  'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME',
  'MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
  'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
  'XDG_STATE_HOME',
  'CODEX_HOME',
  'USERPROFILE',
  'HOME',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_OPTIONS',
]);
const panelAdapterIds = new WeakMap();
let nextPanelAdapterId = 1;

function panelAdapterKey(value) {
  if (value === undefined) return 'u';
  if (value === null) return 'n';
  if (typeof value !== 'object' && typeof value !== 'function') return `p:${String(value)}`;
  let id = panelAdapterIds.get(value);
  if (id === undefined) {
    id = nextPanelAdapterId++;
    panelAdapterIds.set(value, id);
  }
  return `o:${id}`;
}

function readPanelEnvValue(env, key, platform) {
  if (!env || typeof env !== 'object') return null;
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    const matched = Object.keys(env).findLast(k => k.toUpperCase() === upper);
    return matched !== undefined && env[matched] != null ? String(env[matched]) : null;
  }
  return Object.hasOwn(env, key) && env[key] != null ? String(env[key]) : null;
}

function safeDiagStateDir(context) {
  try {
    const platform = context.platform ?? process.platform;
    return context.stateDir || defaultStateDir({ env: context.env || process.env, platform });
  } catch {
    return undefined;
  }
}

function panelScanKey({ config, context, ownerThreadId }) {
  const platform = config.platform ?? process.platform;
  const resolvedState = path.resolve(config.stateDir);
  const normState = platform === 'win32' ? resolvedState.toLowerCase() : resolvedState;
  const resolvedRegistry = config.registryDir ? path.resolve(config.registryDir) : '';
  const normRegistry = platform === 'win32' ? resolvedRegistry.toLowerCase() : resolvedRegistry;
  const env = config.env || {};
  return JSON.stringify([
    platform,
    normState,
    normRegistry,
    ownerThreadId,
    config.env === process.env,
    ...PANEL_SCAN_ENV_KEYS.map(key => readPanelEnvValue(env, key, platform)),
    panelAdapterKey(config.antigravity),
    panelAdapterKey(config.opencode),
    panelAdapterKey(context?.processProbe),
  ]);
}

function runCoalescedPanelScan({ config, context, ownerThreadId, signal, scan, allowRetry = true }) {
  throwIfStopped(signal);
  const key = panelScanKey({ config, context, ownerThreadId });
  let entry = inFlightPanelScans.get(key);
  const joined = Boolean(entry);
  if (!entry) {
    const upstream = startCall({ deadlineMs: CALL_DEADLINE_MS });
    setCallPhase(upstream.signal, 'route');
    const created = { upstream, waiters: 0, promise: null };
    inFlightPanelScans.set(key, created);
    created.promise = runWithDiagContext({
      stateDir: config.stateDir,
      env: config.env,
      trace: crypto.randomBytes(8).toString('hex'),
      comp: 'service',
      op: 'bridge_panel',
      quietSuccess: true,
    }, async () => scan(upstream.signal)).finally(() => {
      upstream.dispose();
      if (inFlightPanelScans.get(key) === created) inFlightPanelScans.delete(key);
    });
    // Prevent unhandledRejection when all waiters abort before upstream settles.
    created.promise.catch(() => {});
    entry = created;
  }
  entry.waiters++;
  annotateDiag({ counts: { coalesced: joined, waiters: entry.waiters } });
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      entry.waiters--;
      if (entry.waiters <= 0) {
        if (inFlightPanelScans.get(key) === entry) inFlightPanelScans.delete(key);
        entry.upstream.cancel(signal.reason);
        entry.upstream.dispose();
      }
      reject(stopError(signal));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      result => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters--;
        try {
          throwIfStopped(signal);
          resolve(structuredClone(result));
        } catch (err) {
          reject(err);
        }
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters--;
        try {
          throwIfStopped(signal);
          const upstreamExpired = (entry.upstream.signal.aborted && entry.upstream.signal.reason?.code === 'BRIDGE_DEADLINE') ||
            (!entry.upstream.signal.aborted && remainingMs(entry.upstream.signal) <= 0);
          if (joined && allowRetry && error?.code === 'BRIDGE_DEADLINE' && upstreamExpired) {
            runCoalescedPanelScan({ config, context, ownerThreadId, signal, scan, allowRetry: false })
              .then(resolve, reject);
            return;
          }
        } catch (err) {
          reject(err);
          return;
        }
        reject(error);
      },
    );
  });
}

export async function executeBridgeTool(name, args = {}, context = {}) {
  const env = context.env || process.env;
  const resolvedStateDir = safeDiagStateDir(context);
  const execute = async () => {
    if (resolvedStateDir) annotateDiag({ stateDir: resolvedStateDir });
    // Library callers and tests may bring no deadline; every call gets one (D02).
    const call = ensureCall(context.signal);
    try {
      const result = await runBridgeTool(name, args, { ...context, signal: call.signal });
      const out = name === 'panel_retry_notice' ? (result?.notice_outcome ?? result?.outcome) : result?.outcome;
      const settlementDegraded = out?.reason === 'settlement_failed' ||
        result?.outcome?.reason === 'settlement_failed' ||
        result?.notice_outcome?.reason === 'settlement_failed';
      const noticeDegraded = (name === 'panel_send' && result?.notice_outcome && result.notice_outcome.delivered !== true) || settlementDegraded;
      const ok = out ? out.delivered === true : true;
      annotateDiag({
        ok,
        ...(!ok ? { lvl: 'error' } : noticeDegraded ? { lvl: 'warn' } : {}),
        ...(out?.reason ? { reason: out.reason } : {}),
        ...(out?.delivered !== undefined ? { delivered: out.delivered } : {}),
        ...(out?.retry ? { retry: out.retry } : {}),
      });
      return result;
    } catch (error) {
      if (!error.outcome && !error.reason && (['EROFS', 'ENOSPC', 'EDQUOT'].includes(error.code) ||
          ['open', 'read', 'write', 'stat', 'lstat', 'unlink', 'mkdir', 'link', 'rename', 'scandir', 'realpath'].includes(error.syscall))) {
        error = failure('The bridge could not read or save its records. Check free space and write access, then run bridge_doctor.', 'state_unavailable');
      }
      // Every send error says whether the message went out, in its outcome and in its text.
      if (SEND_TOOLS.has(name) && error instanceof Error) {
        error.outcome = errorOutcome(error);
        error.message = sendErrorText(error.message, error.outcome);
      }
      const out = errorOutcome(error);
      annotateDiag({
        ok: false,
        reason: out.reason,
        delivered: out.delivered,
        retry: out.retry,
        ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
      });
      throw error;
    } finally {
      call.dispose();
    }
  };
  if (currentTraceId()) return execute();
  return runWithDiagContext({
    stateDir: resolvedStateDir,
    env,
    comp: 'service',
    op: name,
    quietSuccess: name === 'bridge_doctor' || name === 'list_deliveries',
    ...(name === 'bridge_doctor' ? { slowCallMs: 15_000, slowPhaseMs: 10_000 } : {}),
  }, execute);
}

export const MAX_PANEL_CURSOR_LENGTH = 2048;
const PANEL_CURSOR_TRUNCATED_WARNING = 'Some additional conversation pages could not be encoded in the catalog cursor and were omitted.';

export function encodePanelCursor(pending) {
  const queue = pending.filter(item => item && typeof item.app === 'string' && typeof item.cursor === 'string' && item.cursor.trim());
  if (queue.length === 0) return { cursor: null, truncated: false };
  if (queue.length === 1 && queue[0].app === DEFAULT_PANEL_APP) {
    if (queue[0].cursor.length <= MAX_PANEL_CURSOR_LENGTH) {
      return { cursor: queue[0].cursor, truncated: false };
    }
    return { cursor: null, truncated: true };
  }
  for (let count = queue.length; count >= 1; count--) {
    const slice = queue.slice(0, count);
    if (slice.length === 1 && slice[0].app === DEFAULT_PANEL_APP) {
      if (slice[0].cursor.length <= MAX_PANEL_CURSOR_LENGTH) {
        return { cursor: slice[0].cursor, truncated: count < queue.length };
      }
      continue;
    }
    const encoded = Buffer.from(JSON.stringify({ v: 2, q: slice.map(item => [item.app, item.cursor]) })).toString('base64url');
    if (encoded.length <= MAX_PANEL_CURSOR_LENGTH) {
      return { cursor: encoded, truncated: count < queue.length };
    }
  }
  return { cursor: null, truncated: true };
}

export function decodePanelCursor(rawCursor) {
  if (typeof rawCursor !== 'string' || !rawCursor.trim() || rawCursor.length > MAX_PANEL_CURSOR_LENGTH) {
    throw failure('Invalid catalog cursor.', 'invalid_argument');
  }
  if (/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.v === 2) {
      if (!Array.isArray(parsed.q) || parsed.q.length === 0) {
        throw failure('Invalid catalog cursor.', 'invalid_argument');
      }
      const queue = [];
      const seenApps = new Set();
      for (const entry of parsed.q) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' || !entry[1].trim()) {
          throw failure('Invalid catalog cursor.', 'invalid_argument');
        }
        const provider = getPeerProvider(entry[0]);
        if (!provider || !provider.supportsCatalogCursor || seenApps.has(provider.id)) {
          throw failure('Invalid catalog cursor.', 'invalid_argument');
        }
        seenApps.add(provider.id);
        queue.push({ app: provider.id, cursor: entry[1] });
      }
      return { current: queue[0], rest: queue.slice(1) };
    }
  }
  return { current: { app: DEFAULT_PANEL_APP, cursor: rawCursor }, rest: [] };
}

async function runBridgeTool(name, args, context) {
  throwIfStopped(context.signal);
  let config;
  try { config = settings(context); } catch (error) {
    // A split or inaccessible root must not be passed to a registry check or host publication.
    if (name !== 'bridge_doctor' || error.reason !== 'state_unavailable') throw error;
    const checks = [{ name: 'state_directory', status: 'fail', detail: error.message }];
    return { application: 'unknown', ready: false, checks, issues: issuesOf([{ ...checks[0], reason: error.reason }]),
      diagnosis: { reason: error.reason, next_action: 'Check that all apps select the same usable shared state directory.' } };
  }
  if (name === 'bridge_doctor') return bridgeDoctor(context, config);
  if (name === 'list_conversations') return listConversations(args, context, config);
  if (name === 'send') {
    if (!getProvider(args.app)) throw invalidAppError();
    if (args.transport !== undefined && args.app !== 'codex') {
      throw failure('transport is only supported when app is "codex".', 'invalid_argument');
    }
  }
  const { expected_owner_thread_id: expectedOwnerThreadId, ...panelArgs } = name.startsWith('panel_') ? args : {};
  const who = await caller(context, config, { publish: name === 'panel_retry_notice', expectedOwnerThreadId,
    toolCallInfo: { name, args, verify: SEND_TOOLS.has(name) } });
  if (['bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice'].includes(name)) {
    if (who.kind !== 'codex' || who.transport !== 'desktop') throw failure('The conversation panel is available only from a Codex Desktop chat.', 'wrong_tool');
    if (name === 'panel_send') return manualSend(panelArgs, context);
    if (name === 'panel_retry_notice') return retryManualNotice(panelArgs, context);
    if (name === 'panel_history') {
      if (args.session_id !== undefined && args.target_id !== undefined && args.session_id !== args.target_id) {
        throw failure('session_id and target_id must match when both are provided.', 'invalid_argument');
      }
      setCallPhase(context.signal, 'lookup');
      return getBridgeConversation({
        stateDir: config.stateDir,
        ownerThreadId: who.threadId,
        app: args.app ?? DEFAULT_PANEL_APP,
        sessionId: args.session_id ?? args.target_id,
        limit: args.limit,
        cursor: args.cursor,
        historyOrder: args.history_order,
        signal: context.signal,
      });
    }
    setCallPhase(context.signal, 'route');
    const providers = PEER_PROVIDER_IDS.map(id => PROVIDERS[id]);
    let allSessions = [];
    let fullWarnings = [];
    let publicWarnings = [];
    let nextCursor = null;
    let pendingCursorApps = [];
    const encodedAppsOf = (queue, encoded) => {
      if (!encoded.cursor) return [];
      if (!encoded.truncated) return queue.map(item => item.app);
      const decodedRemaining = decodePanelCursor(encoded.cursor);
      return [decodedRemaining.current.app, ...decodedRemaining.rest.map(item => item.app)];
    };
    if (args.cursor !== undefined) {
      const decoded = decodePanelCursor(args.cursor);
      const cursorProvider = PROVIDERS[decoded.current.app];
      let exchange;
      let contactWarnings = [];
      if (cursorProvider.id !== DEFAULT_PANEL_APP) {
        const contactsResult = await listAllBridgeContacts({
          stateDir: config.stateDir, ownerThreadId: who.threadId, signal: context.signal,
        });
        contactWarnings = contactsResult.warnings;
        const bucket = contactsResult.byApp.get(cursorProvider.id) ?? { contacts: new Map(), orders: new Map() };
        exchange = { contacts: bucket.contacts, orders: bucket.orders, warnings: [] };
      }
      const page = await cursorProvider.listPanelCatalog({
        config, context, ownerThreadId: who.threadId, exchange, cursor: decoded.current.cursor, signal: context.signal,
      });
      allSessions = page.sessions;
      const nextQueue = [
        ...(typeof page.next_cursor === 'string' && page.next_cursor ? [{ app: cursorProvider.id, cursor: page.next_cursor }] : []),
        ...decoded.rest,
      ];
      const encodedNext = encodePanelCursor(nextQueue);
      nextCursor = encodedNext.cursor;
      pendingCursorApps = encodedAppsOf(nextQueue, encodedNext);
      const truncationWarnings = encodedNext.truncated ? [PANEL_CURSOR_TRUNCATED_WARNING] : [];
      fullWarnings = [...new Set([...contactWarnings, ...page.warnings, ...truncationWarnings])];
      publicWarnings = [...new Set([
        ...contactWarnings.filter(w => historyWarnings.includes(w)),
        ...page.publicWarnings,
        ...page.warnings.filter(w => historyWarnings.includes(w)),
        ...truncationWarnings,
      ])];
    } else {
      ({ allSessions, fullWarnings, publicWarnings, nextCursor, pendingCursorApps } = await runCoalescedPanelScan({
        config,
        context,
        ownerThreadId: who.threadId,
        signal: context.signal,
        async scan(upstreamSignal) {
          const scanContext = { ...context, signal: upstreamSignal };
          const contactsResult = await listAllBridgeContacts({
            stateDir: config.stateDir, ownerThreadId: who.threadId, signal: upstreamSignal,
          });
          const results = await Promise.all(providers.map(async provider => {
            const bucket = contactsResult.byApp.get(provider.id) ?? { contacts: new Map(), orders: new Map() };
            try {
              return await provider.listPanelCatalog({
                config,
                context: scanContext,
                ownerThreadId: who.threadId,
                exchange: { contacts: bucket.contacts, orders: bucket.orders, warnings: [] },
                cursor: undefined,
                signal: upstreamSignal,
              });
            } catch {
              throwIfStopped(upstreamSignal);
              const fallbackSessions = [...bucket.contacts.entries()].map(([sessionId, lastContact]) => ({
                app: provider.id,
                session_id: sessionId,
                title: '',
                cwd: '',
                live: false,
                last_activity_at: null,
                last_contact_at: lastContact,
              }));
              const warning = `${provider.displayName} conversations could not be listed. Refresh to retry.`;
              return { sessions: fallbackSessions, warnings: [warning], publicWarnings: [warning], next_cursor: null };
            }
          }));
          const orderOf = row => contactsResult.byApp.get(row.app)?.orders.get(row.session_id) ?? 0;
          const scannedSessions = results.flatMap(result => result.sessions).sort((left, right) =>
            orderOf(right) - orderOf(left) ||
            (right.last_activity_at ?? 0) - (left.last_activity_at ?? 0) ||
            left.app.localeCompare(right.app) ||
            left.session_id.localeCompare(right.session_id));
          const pendingCursors = providers
            .map((provider, index) => ({ app: provider.id, cursor: results[index]?.next_cursor }))
            .filter(item => typeof item.cursor === 'string' && item.cursor);
          const encodedNext = encodePanelCursor(pendingCursors);
          const scannedNextCursor = encodedNext.cursor;
          const scannedPendingCursorApps = encodedAppsOf(pendingCursors, encodedNext);
          const truncationWarnings = encodedNext.truncated ? [PANEL_CURSOR_TRUNCATED_WARNING] : [];
          const scannedFullWarnings = [...new Set([...contactsResult.warnings, ...results.flatMap(result => result.warnings), ...truncationWarnings])];
          const scannedPublicWarnings = [...new Set([
            ...contactsResult.warnings.filter(w => historyWarnings.includes(w)),
            ...results.flatMap(result => [
              ...result.publicWarnings,
              ...result.warnings.filter(w => historyWarnings.includes(w)),
            ]),
            ...truncationWarnings,
          ])];
          return {
            allSessions: scannedSessions,
            fullWarnings: scannedFullWarnings,
            publicWarnings: scannedPublicWarnings,
            nextCursor: scannedNextCursor,
            pendingCursorApps: scannedPendingCursorApps,
          };
        },
      }));
    }
    // The model sees only what opens the panel: live sessions, which list_conversations already
    // shows it. Archived titles and project paths travel as UI-only result metadata (PR02).
    // config.toml is not the Enter action Codex applies (K03), so the 1.0 field names the safe mode.
    return {
      owner_thread_id: who.threadId,
      application: 'codex',
      default_app: DEFAULT_PANEL_APP,
      providers: panelProviderDescriptors({ publicOnly: true }),
      sessions: allSessions.filter(chat => chat.live),
      warnings: publicWarnings,
      composer_enter_behavior: 'cmdAlways',
      [PANEL_CATALOG]: {
        history_order: 'commit',
        ...(config.platform === 'darwin' ? { owner_copy_available: false } : {}),
        default_app: DEFAULT_PANEL_APP,
        providers: panelProviderDescriptors(),
        sessions: allSessions,
        warnings: fullWarnings,
        next_cursor: nextCursor,
        pending_cursor_apps: pendingCursorApps,
      },
    };
  }
  if (name === 'list_deliveries') {
    setCallPhase(context.signal, 'lookup');
    let deliveries = [], issues = [];
    try {
      ({ rows: deliveries, issues } = await listMessages(ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) }),
        { limit: args.limit ?? 20, messageId: args.message_id }, sender(who), context.signal));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    annotateDiag({ counts: { returned: deliveries.length, ...(issues.length ? { issues: issues.length } : {}) } });
    return { application: who.kind, sender_id: sender(who).id, deliveries: deliveries.map(publicDelivery), ...(issues.length ? { issues } : {}) };
  }
  if (name !== 'send') throw failure('Unknown bridge tool', 'invalid_argument');
  const sent = await sendMessage(args, context, config, who);
  if (context.manual) return sent;
  // The public projection is fresh: change no reserved row, transport body, or panel receipt.
  if (args.include_message === false) delete sent.delivery.message;
  return { ...sent, summary: sent.delivery.accepted_into_queue
    ? 'Accepted into the recipient’s queue. No resend needed.'
    : 'Handed off; recipient outcome unknown.' };
}
