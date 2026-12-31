// Codex provider facade: Desktop pipe, local daemon/CLI queue, and macOS SSH discovery, delivery, and diagnostics.
// Wraps Codex transports and task identity behind the standard provider contract.

import { beforeWrite, deadlineOf, INQUIRY_ATTEMPT_MS, inquire, isCancelledError, monotonicNow, remainingMs, setCallPhase, stopError, throwIfStopped, WRITE_RESERVE_MS } from '../../call-time.mjs';
import { annotateDiag } from '../../diagnostics.mjs';
import { canonicalLocalSocket, localSocketPresence } from '../../local-socket.mjs';
import { failure, REASONS } from '../../outcome.mjs';
import { codexPeerContent, collaboratorNotice, formatSenderLabel, modelHeader, quoted, sanitizeSingleLine } from '../../peer-framing.mjs';
import { ownerId } from '../../store.mjs';
import { readEnv } from './binary.mjs';
import {
  ABNORMAL_CLOSE, DaemonUnavailableError, listTerminalThreads, normalizeCodexThreadId, NOT_RUNNING_MESSAGE,
  openDaemon, queueRefusal, queueTargetRefusal, queueToTerminalThread, readDaemonVersions, readTerminalPlan,
  readTerminalThread, submitAppServerInput, TerminalNotLoadedError,
} from './daemon.mjs';
import { desktopCompatible, listCodexChats, listCodexTools, MAX_CODEX_CHAT_LIMIT, sendToCodex } from './desktop.mjs';
import { getCodexHosts } from './host.mjs';
import { validateSshHostAlias } from './ssh.mjs';

// Provider metadata
export const id = 'codex';
export const displayName = 'Codex';
export const direction = 'to_codex';
export const issueSources = Object.freeze(['desktop', 'terminal', 'ssh']);
export const maxListLimit = MAX_CODEX_CHAT_LIMIT;

// Desktop probes are repeatable reads. Bound the entire search as well as each transient attempt.
const DESKTOP_TIMEOUTS = { connectMs: 4_000, catalogMs: 12_000, listMs: 15_000, budgetMs: 25_000 };
const DOCTOR_DAEMON_BUDGET_MS = 6000;
const OPTIONAL_DAEMON_ROUTE_ATTEMPT_MS = 6_000;
const OPTIONAL_DAEMON_ROUTE_BUDGET_MS = 12_000;
const OPTIONAL_DAEMON_LIST_ATTEMPT_MS = 6_000;
const OPTIONAL_DAEMON_LIST_BUDGET_MS = 8_000;
const CATALOG_CACHE_MAX = 32;
const CATALOG_CACHE_TTL_MS = 120_000;
const explicitRouteAdvice = 'Confirm with the user whether the session is open in Desktop or CLI. Send on that explicit transport with a new message_id, without the retry flag.';

// The context each Desktop pipe last accepted in this MCP process. A send reuses it instead of
// proving it again with chat discovery, so a stalled discovery tool cannot block delivery.
const acceptedContexts = new Map();
// Bounded in-memory cache of desktopCompatible() tool catalogs keyed by canonical pipePath.
// Incompatible catalogs are NEVER cached.
const compatibleCatalogs = new Map();

function setAcceptedContext(pipePath, threadId) {
  const key = canonicalLocalSocket(pipePath) ?? pipePath;
  if (!key || !threadId) return;
  if (acceptedContexts.has(key)) acceptedContexts.delete(key);
  else if (acceptedContexts.size >= CATALOG_CACHE_MAX) {
    acceptedContexts.delete(acceptedContexts.keys().next().value);
  }
  acceptedContexts.set(key, threadId);
}

function getCachedCatalog(pipePath) {
  const key = canonicalLocalSocket(pipePath) ?? pipePath;
  if (!key) return undefined;
  const entry = compatibleCatalogs.get(key);
  if (!entry) return undefined;
  if (monotonicNow() - entry.cachedAt >= CATALOG_CACHE_TTL_MS) {
    compatibleCatalogs.delete(key);
    return undefined;
  }
  return entry.catalog;
}

function setCachedCatalog(pipePath, catalog) {
  const key = canonicalLocalSocket(pipePath) ?? pipePath;
  if (!key || !desktopCompatible(catalog)) return;
  if (compatibleCatalogs.has(key)) compatibleCatalogs.delete(key);
  else if (compatibleCatalogs.size >= CATALOG_CACHE_MAX) {
    compatibleCatalogs.delete(compatibleCatalogs.keys().next().value);
  }
  compatibleCatalogs.set(key, { catalog, cachedAt: monotonicNow() });
}

function evictCachedCatalog(pipePath) {
  const key = canonicalLocalSocket(pipePath) ?? pipePath;
  if (key) compatibleCatalogs.delete(key);
}

const desktopHandlerStalled = error => error.rpcCode === -32000 || error.code === -32000;

function desktopInterrupted(error) {
  return error.inconclusive === true || isCancelledError(error) || desktopHandlerStalled(error) ||
    ['DESKTOP_TIMEOUT', 'ATTEMPT_TIMEOUT', 'BRIDGE_DEADLINE', 'BRIDGE_OUTPUT_BUSY'].includes(error.code);
}

function shouldEvictCatalog(error) {
  return !desktopInterrupted(error) && (error.code === 'ENDPOINT_GONE' || error.deliveryUnknown === true ||
    ['protocol_incompatible', 'route_unavailable', 'request_rejected', 'access_denied'].includes(error.reason));
}

// Identity & formatting helpers
export const ledgerId = who => who.threadId;
export const senderEndpoint = who => ({ kind: 'codex', id: who.threadId });
export const senderLabel = who => formatSenderLabel('Codex task', who.threadId);
export const clientName = who => `codex-${who.transport}`;

function callerMetadataError(message) {
  return failure(message, 'caller_invalid', { application: 'codex' });
}

export function hasCodexCallerMetadata(meta) {
  return meta != null && ['x-codex-turn-metadata', 'openai/threadId', 'openai/thread_id',
    'codex/threadId', 'codexThreadId', 'codex_thread_id', 'threadId', 'thread_id', 'thread'].some(key => Object.hasOwn(meta, key));
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function codexThreadId(metadata = {}) {
  let turn = metadata['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { throw callerMetadataError('Invalid Codex turn metadata'); }
  }
  if (turn !== undefined && (turn === null || typeof turn !== 'object' || Array.isArray(turn))) throw callerMetadataError('Invalid Codex turn metadata');
  if (Object.hasOwn(metadata, 'thread') && metadata.thread !== undefined && !isPlainObject(metadata.thread)) {
    throw callerMetadataError('Invalid Codex task identity in MCP metadata');
  }
  const candidates = [turn?.thread_id, metadata['openai/threadId'], metadata['openai/thread_id'],
    metadata['codex/threadId'], metadata.codexThreadId, metadata.codex_thread_id, metadata.threadId,
    metadata.thread_id, Object.hasOwn(metadata, 'thread') ? metadata.thread?.id : undefined].filter(v => v !== undefined);
  if (candidates.some(v => typeof v !== 'string' || !v.trim() || /[\r\n\0]/.test(v))) {
    throw callerMetadataError('Invalid Codex task identity in MCP metadata');
  }
  const identities = [...new Set(candidates.map(v => normalizeCodexThreadId(v.trim())))];
  if (identities.length > 1) throw callerMetadataError('Conflicting Codex task identities in MCP metadata');
  // A server can serve multiple tasks. Its startup CODEX_THREAD_ID identifies
  // the host context, not necessarily the task making this particular call.
  const threadId = identities[0];
  if (!threadId) throw callerMetadataError('The calling Codex task identity is unavailable in this tool call.');
  try {
    return ownerId(threadId);
  } catch {
    throw callerMetadataError('Invalid Codex task identity in MCP metadata');
  }
}

export function codexIdentity(metadata = {}, env = process.env) {
  const threadId = codexThreadId(metadata);
  if (!env.CODEX_APP_TOOLS_PIPE_PATH) throw callerMetadataError('Codex Desktop did not provide its local app-tools pipe');
  return { threadId, pipePath: env.CODEX_APP_TOOLS_PIPE_PATH };
}

const MISSING_CODEX_BIN_RE = /^The Codex executable was not found\b/i;

/** A Desktop-only user, without the Codex CLI or a running daemon, should not see a terminal warning on every listing;
 * bridge_doctor still reports it. */
export function shouldReportTerminalUnavailable(error, desktopSucceeded) {
  return !(desktopSucceeded === true && error instanceof DaemonUnavailableError &&
    (MISSING_CODEX_BIN_RE.test(error.message) || error.message === NOT_RUNNING_MESSAGE));
}

export function classifyError(error) {
  if (error instanceof TerminalNotLoadedError) return 'target_unavailable';
  if (error?.code === 'DESKTOP_TIMEOUT' || error?.code === 'DAEMON_TIMEOUT') return 'route_unverified';
  if (error?.code === 'ENDPOINT_GONE' || error instanceof DaemonUnavailableError) return 'route_unavailable';
  return null;
}

function transportReason(error, signal) {
  if (typeof error.reason === 'string' && Object.hasOwn(REASONS, error.reason)) return error.reason;
  if (signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY') return 'server_busy';
  if (error.code === 'BRIDGE_DEADLINE') return 'deadline';
  if (isCancelledError(error)) return signal?.reason?.code === 'BRIDGE_DEADLINE' ? 'deadline' : 'cancelled';
  const classified = classifyError(error);
  if (classified) return classified;
  if (typeof error.code === 'number' || error.rpcCode !== undefined) return 'request_rejected';
  return 'internal_error';
}

function doctorFact(detail) {
  const end = detail?.indexOf('. ');
  return end >= 0 ? detail.slice(0, end + 1) : detail;
}

function sshHost(config) {
  if (config.platform !== 'darwin') return null;
  if (!config.env.MULTI_AGENT_BRIDGE_SSH_HOST) throw failure('No SSH route is configured on macOS. Set MULTI_AGENT_BRIDGE_SSH_HOST to the intended SSH alias.', 'setup_incomplete');
  return {
    sshHostAlias: validateSshHostAlias(config.env.MULTI_AGENT_BRIDGE_SSH_HOST),
    ...(config.sshSpawn ? { spawnImpl: config.sshSpawn } : {}),
  };
}

const DIAG_LIST_COUNTS = Symbol.for('multi-agent-bridge.diagListCounts');

const isExpectedOptionalDaemonSkip = (error, env) =>
  error instanceof DaemonUnavailableError && (
    /^Codex terminal support is disabled/.test(error.message) ||
    error.message === NOT_RUNNING_MESSAGE ||
    (!readEnv(env, 'MULTI_AGENT_BRIDGE_CODEX_BIN') && MISSING_CODEX_BIN_RE.test(error.message))
  );

/** Run `action` on a new daemon connection and close it, unless `keep(result, connection)` takes it over. */
async function withDaemon(config, signal, action, { timeoutMs, keep, optional = false } = {}) {
  const connection = await openDaemon({
    env: config.env,
    signal,
    optional,
    ...(config.daemon ?? {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  let kept = false;
  try {
    const result = await action(connection);
    kept = keep?.(result, connection) === true;
    return result;
  } finally { if (!kept) connection.close(); }
}

// Class (a): a repeatable daemon check gets the shared 3 × 15 s attempts (or tighter optional caps), each on a fresh proxy.
function daemonInquiry(config, signal, action, { keep, onAttempt, attemptMs: requestedAttemptMs, budgetMs, optional = false } = {}) {
  const until = budgetMs === undefined ? undefined : monotonicNow() + budgetMs;
  const attemptMs = Math.min(config.daemon?.timeoutMs ?? INQUIRY_ATTEMPT_MS, requestedAttemptMs ?? INQUIRY_ATTEMPT_MS);
  return inquire(async attempt => {
    onAttempt?.(attempt);
    try { return await withDaemon(config, attempt.signal, connection => action(connection, attempt), { timeoutMs: attempt.timeoutMs, keep, optional }); }
    catch (error) {
      if (error.code === 'DAEMON_TIMEOUT') error.transient = true;
      else if (error instanceof DaemonUnavailableError && !error.reason) error.reason = 'route_unavailable';
      throw error;
    }
  }, { signal, attemptMs, until });
}

/** Creation origin does not identify a thread's current client. A stored, unloaded
 * thread needs an explicit transport; a loaded daemon thread is directly addressable.
 * The connection that found a loaded thread is kept in `held` for its send (O02). */
async function resolveTerminalTarget(threadId, transport, config, signal, held) {
  if (!['auto', 'desktop', 'terminal'].includes(transport)) throw failure('Invalid Codex transport. Choose auto, desktop, or terminal.', 'invalid_argument');
  const clearHeld = () => {
    if (!held) return;
    held.connection?.close();
    held.connection = null;
  };
  if (transport === 'desktop') {
    clearHeld();
    return false;
  }
  const keep = (thread, connection) => {
    if (!held || held.closed || !thread || thread.status?.type === 'notLoaded') return false;
    held.connection?.close();
    held.connection = connection;
    return true;
  };
  const optional = transport === 'auto';
  try {
    const thread = await daemonInquiry(config, signal, async (connection, attempt) => {
      const found = await readTerminalThread(connection, threadId, { signal: attempt.signal, timeoutMs: attempt.timeoutMs });
      throwIfStopped(attempt.signal);
      return found;
    }, {
      keep,
      onAttempt: clearHeld,
      optional,
      ...(optional ? { attemptMs: OPTIONAL_DAEMON_ROUTE_ATTEMPT_MS, budgetMs: OPTIONAL_DAEMON_ROUTE_BUDGET_MS } : {}),
    });
    if (!thread) {
      clearHeld();
      if (transport === 'terminal') throw failure('The selected Codex session was not found in the Codex daemon thread store.', 'target_unavailable');
      return false;
    }
    const queueRoute = thread.status?.type === 'notLoaded';
    if (queueRoute) clearHeld();
    if (queueRoute && transport === 'auto') throw failure('The selected Codex session is not loaded in the daemon, so the bridge cannot tell where it is open. Ask the user whether it is open in Codex Desktop (transport desktop) or Codex CLI (transport terminal); a listing’s source does not show this.', 'invalid_argument');
    return { queueRoute, allowQueue: transport === 'terminal' };
  } catch (error) {
    clearHeld();
    throwIfStopped(signal);
    // Explicit terminal selection also supports a standalone CLI without a running daemon.
    // The queue command still enforces the kill switch and validates the exact thread ID.
    if (error.reason === 'access_denied' || ['EACCES', 'EPERM'].includes(error.code)) throw failure('Access to the selected Codex route was denied. Resolve authorization before retrying.', 'access_denied');
    if (error.inconclusive) throw failure('The Codex daemon did not answer the routing check in time. Retry the same call.', 'route_unverified');
    if (error instanceof DaemonUnavailableError) return transport === 'terminal'
      ? { queueRoute: true, queueOnly: true, allowQueue: true } : false;
    throw error;
  }
}

/** Repeat only the final read-only routing proof. Keep its connection for a single dispatch outside
 * the inquiry, leaving the write reserve intact. A timeout never authorizes the queue. */
async function terminalPlan(held, config, threadId, signal) {
  beforeWrite(signal); // Pre-proof gate: too little time to prove and write is the call's deadline.
  // A timed-out read or an abnormally lost proxy leaves the route unexplained: what follows it is never queued.
  let fenced = false, reconnecting = false;
  let activeKept = null;
  const unverified = () => failure('The Codex daemon could not verify the final route. Retry the same call.', 'route_unverified');
  try {
    return await inquire(async attempt => {
      const kept = attempt.attempt === 1 ? held.connection : null;
      if (!kept) {
        activeKept?.close();
        held.connection?.close(); // A late successful proof may briefly have retained its proxy.
      }
      held.connection = null;
      activeKept = kept;
      const read = async connection => {
        const plan = await readTerminalPlan(connection, { threadId, signal: attempt.signal, timeoutMs: attempt.timeoutMs });
        throwIfStopped(attempt.signal);
        return plan;
      };
      try {
        if (!kept) return await withDaemon(config, attempt.signal, read, {
          timeoutMs: attempt.timeoutMs,
          keep: (_plan, connection) => {
            if (held.closed) return false;
            held.connection?.close();
            held.connection = connection;
            return true;
          },
        });
        const plan = await read(kept);
        if (held.closed) {
          kept.close();
          throw stopError(attempt.signal);
        }
        held.connection = kept;
        activeKept = null;
        return plan;
      } catch (error) {
        if (activeKept === kept) activeKept = null;
        kept?.close();
        // The kept proxy that went away before answering gets one fresh read (O02, R4C03). A denial or an
        // invalid reply is never transient, and a fresh proxy's own loss is final.
        if (error.code === 'DAEMON_TIMEOUT' || (kept && (error instanceof DaemonUnavailableError || error.lostBeforeAnswer))) error.transient = true;
        throw error;
      }
    }, {
      signal,
      attemptMs: Math.min(INQUIRY_ATTEMPT_MS, config.daemon?.timeoutMs ?? Infinity),
      until: monotonicNow() + remainingMs(signal) - WRITE_RESERVE_MS,
      onTransient: error => {
        if (reconnecting) throw unverified(); // A timeout on the one fresh proof must not open a third proxy.
        reconnecting = error.code === ABNORMAL_CLOSE;
        fenced ||= reconnecting || ['ATTEMPT_TIMEOUT', 'DAEMON_TIMEOUT'].includes(error.code);
      },
    });
  } catch (error) {
    activeKept?.close();
    activeKept = null;
    // Explicit cancellation stays cancellation; the call's budget ending during the proof leaves it unverified (R4C04, as R3S01).
    if (signal?.aborted && signal.reason?.code !== 'BRIDGE_DEADLINE') throw stopError(signal);
    if (error.reason !== 'access_denied' && (remainingMs(signal) <= 0 || signal?.aborted || error.code === 'BRIDGE_DEADLINE' || error.inconclusive ||
        (fenced && (error instanceof DaemonUnavailableError || error instanceof TerminalNotLoadedError)))) {
      throw unverified();
    }
    throw error;
  }
}

// Only connect timeouts (wrote === false) are retried; once Desktop accepted the pipe and received
// the request (wrote === true), wait once for the full attempt budget instead of piling duplicate RPCs.
function createDesktopReader(signal, deadline) {
  return (rpc, cap, action) => {
    let attempts = 0;
    let replied = false;
    return inquire(async attempt => {
      attempts = attempt.attempt;
      replied = false;
      try {
        const value = await action(attempt);
        replied = true;
        return value;
      } catch (error) {
        if (error.code === 'DESKTOP_TIMEOUT') error.transient = error.wrote === false;
        throw error;
      }
    }, {
      signal, until: deadline, attemptMs: cap,
      onTransient(error) {
        // Parsing or scheduling can exhaust the attempt after a reply. Only a proven pre-write timeout is repeatable.
        if (error.code === 'DESKTOP_TIMEOUT' && error.wrote === false) return;
        if (replied) error.wrote = true;
        error.inconclusive = true;
        throw error;
      },
    }).catch(error => {
      if (error && typeof error === 'object') {
        if (!error.rpcMethod) error.rpcMethod = rpc;
        error.attempts = attempts || 1;
      }
      throw error;
    });
  };
}

/** Find a saved Desktop endpoint and context, grouping records by pipe. Pipes that no
 * longer exist are skipped without a connection, and a pipe that stalls is not retried with its
 * other contexts. Returns { host, catalog, chats } on success and always a report of the rest.
 */
async function selectDesktopHost(hosts, config, signal, { limit = 1, targetId, collect = false, compatible = desktopCompatible, bypassCatalogCache = false } = {}) {
  const timeouts = { ...DESKTOP_TIMEOUTS, ...(config.desktop ?? {}) };
  const deadline = Math.min(monotonicNow() + timeouts.budgetMs, deadlineOf(signal) ?? Infinity);
  const read = createDesktopReader(signal, deadline);
  const report = {
    budgetMs: timeouts.budgetMs,
    gone: 0,
    stalled: 0,
    incompatible: 0,
    compatible: 0,
    unchecked: 0,
    errors: [],
    livePipeCount: 0,
    contextCount: 0,
    lastTimeout: null,
    lastError: null,
  };
  let catalogCacheHit = false;
  let runtimeGone = 0;
  let runtimeGoneContexts = 0;
  try {
    const allPipes = new Map();
    let empty, chosen, fallbackCandidate, acceptedFallback;
    const listed = new Map(), pinnedIds = new Set();
    for (const host of hosts) {
      const pipePath = host && canonicalLocalSocket(host.pipePath);
      if (!pipePath) continue;
      if (!allPipes.has(pipePath)) allPipes.set(pipePath, []);
      if (typeof host.threadId === 'string' && host.threadId.trim() && !allPipes.get(pipePath).includes(host.threadId)) {
        allPipes.get(pipePath).push(host.threadId);
      }
    }
    const present = localSocketPresence();
    const livePipes = new Map();
    let contextCount = 0;
    for (const [pipePath, contexts] of allPipes) {
      if (present(pipePath) === false) {
        report.gone++;
        acceptedContexts.delete(pipePath);
        evictCachedCatalog(pipePath);
        continue;
      }
      livePipes.set(pipePath, contexts);
      contextCount += contexts.length;
    }
    for (const key of acceptedContexts.keys()) if (present(key) === false) acceptedContexts.delete(key);
    for (const key of compatibleCatalogs.keys()) if (present(key) === false) compatibleCatalogs.delete(key);
    report.livePipeCount = livePipes.size;
    report.contextCount = contextCount;

    const failed = (error, rpc, localErrors, onLocalError, onIncompatible) => {
      if (error.reason === 'access_denied' && targetId) throw error;
      throwIfStopped(signal);
      if (error.code === 'BRIDGE_DEADLINE') throw error;
      if (error.code === 'ENDPOINT_GONE') {
        report.gone++;
        return;
      }
      // Parsing a verified app-tools error can outlast the attempt without losing the reply.
      if (!desktopHandlerStalled(error) && (error.inconclusive || error.code === 'DESKTOP_TIMEOUT' || error.code === 'ATTEMPT_TIMEOUT')) {
        report.lastTimeout = {
          rpc: error.rpcMethod ?? rpc,
          wrote: typeof error.wrote === 'boolean' ? error.wrote : false,
          elapsedMs: Number.isFinite(error.elapsedMs) ? error.elapsedMs : undefined,
          attempts: Number.isInteger(error.attempts) ? error.attempts : 1,
        };
        report[monotonicNow() >= deadline - 1 ? 'unchecked' : 'stalled']++;
        return;
      }
      if (error.reason === 'protocol_incompatible') {
        if (onIncompatible) onIncompatible();
        else report.incompatible++;
        return;
      }
      const reason = error.reason ?? 'route_unavailable';
      const entry = {
        rpc: error.rpcMethod ?? rpc,
        reason,
        rpcCode: typeof error.rpcCode === 'number' ? error.rpcCode : (typeof error.code === 'number' ? error.code : undefined),
        errCode: typeof error.errCode === 'string' ? error.errCode : (typeof error.code === 'string' ? error.code : undefined),
        wrote: typeof error.wrote === 'boolean' ? error.wrote : undefined,
        elapsedMs: Number.isFinite(error.elapsedMs) ? error.elapsedMs : undefined,
      };
      if (localErrors) {
        localErrors.push(reason);
        onLocalError?.(entry);
      } else {
        report.errors.push(reason);
        if (report.lastError?.rpcCode !== -32000 || entry.rpcCode === -32000) {
          report.lastError = entry;
        }
      }
    };

    for (const [pipePath, contexts] of livePipes) {
      throwIfStopped(signal);
      if (monotonicNow() >= deadline) { report.unchecked += Math.max(1, contexts.length); continue; }
      let catalog = !bypassCatalogCache ? getCachedCatalog(pipePath) : undefined;
      const fromCache = Boolean(catalog);
      if (fromCache) {
        catalogCacheHit = true;
      } else {
        try {
          catalog = await read('tools/list', timeouts.catalogMs, attempt =>
            listCodexTools(pipePath, { signal: attempt.signal, timeoutMs: attempt.timeoutMs, connectTimeoutMs: timeouts.connectMs }));
        } catch (error) {
          // A forced doctor refresh can stall or be cancelled while a compatible catalog is still fresh.
          if (!desktopInterrupted(error)) evictCachedCatalog(pipePath);
          if (error.code === 'ENDPOINT_GONE') {
            runtimeGone++;
            runtimeGoneContexts += contexts.length;
            report.livePipeCount = Math.max(0, livePipes.size - runtimeGone);
            report.contextCount = Math.max(0, contextCount - runtimeGoneContexts);
            acceptedContexts.delete(pipePath);
          }
          failed(error, 'tools/list');
          continue;
        }
        if (desktopCompatible(catalog)) setCachedCatalog(pipePath, catalog);
        else evictCachedCatalog(pipePath);
      }
      const isCompatible = !compatible || compatible(catalog);
      let pipeIncompatibleCounted = !isCompatible;
      if (!isCompatible) {
        report.incompatible++;
        if (!collect || !catalog.some(tool => tool.name === 'list_threads' && tool.namespace)) continue;
      }
      const markPipeIncompatible = () => {
        if (!pipeIncompatibleCounted) {
          report.incompatible++;
          pipeIncompatibleCounted = true;
        }
      };
      let pipeCompatibleCounted = false;
      const markPipeCompatible = () => {
        if (isCompatible && !pipeCompatibleCounted) {
          report.compatible++;
          pipeCompatibleCounted = true;
        }
      };
      // On a cache hit, defer incrementing report.compatible until real IPC succeeds (or fast-path send).
      if (!fromCache) markPipeCompatible();
      const accepted = contexts.includes(acceptedContexts.get(pipePath)) ? acceptedContexts.get(pipePath) : undefined;
      const remainingLivePipes = livePipes.size - runtimeGone;
      if (targetId && remainingLivePipes === 1 && accepted) {
        throwIfStopped(signal);
        markPipeCompatible();
        return { host: { pipePath, threadId: accepted }, catalog, report };
      }
      const probeLimit = (targetId && remainingLivePipes === 1 && !collect) ? 1 : limit;
      const pipeErrors = [];
      let pipeLastError = null;
      let pipeSucceeded = false;
      let pipeTimedOut = false;
      let pipeGone = false;
      for (const threadId of accepted ? [accepted, ...contexts.filter(id => id !== accepted)] : contexts) {
        throwIfStopped(signal);
        if (monotonicNow() >= deadline) { report.unchecked++; continue; }
        try {
          const chats = await read('list_threads', timeouts.listMs, attempt =>
            listCodexChats({
              pipePath,
              contextThreadId: threadId,
              limit: probeLimit,
              pinnedIds,
              signal: attempt.signal,
              catalog,
              timeoutMs: attempt.timeoutMs,
              connectTimeoutMs: timeouts.connectMs,
            }));
          pipeSucceeded = true;
          markPipeCompatible();
          setAcceptedContext(pipePath, threadId);
          // An empty listing proves this context but says nothing about another running app, so the
          // search goes on and settles for it only when no other app lists a chat (F02).
          const candidate = { host: { pipePath, threadId }, catalog, chats, report };
          if (!chats.length) { empty ??= candidate; break; }
          if (collect) {
            chosen ??= candidate;
            for (const chat of chats) if (!listed.has(chat.thread_id)) listed.set(chat.thread_id, chat);
            break;
          }
          if (!targetId || livePipes.size - runtimeGone === 1 || chats.some(chat => chat.thread_id === targetId)) return candidate;
          fallbackCandidate ??= candidate;
          // Another Desktop instance may own the target. A bounded listing cannot prove absence.
          break;
        } catch (error) {
          if (shouldEvictCatalog(error)) evictCachedCatalog(pipePath);
          // Desktop has no explicit context-rejection reply, so a definite failure only makes the next
          // send prove the context again. A stalled or cut-short listing says nothing about it, and
          // dropping it there would let a doctor or discovery call block the next send.
          const waited = error.inconclusive || error.code === 'DESKTOP_TIMEOUT' || error.code === 'ATTEMPT_TIMEOUT';
          const handlerStall = desktopHandlerStalled(error);
          if (!desktopInterrupted(error) && acceptedContexts.get(pipePath) === threadId) acceptedContexts.delete(pipePath);
          if (waited || handlerStall) pipeTimedOut = true;
          if (error.code === 'ENDPOINT_GONE') {
            pipeGone = true;
            runtimeGone++;
            runtimeGoneContexts += contexts.length;
            report.livePipeCount = Math.max(0, livePipes.size - runtimeGone);
            report.contextCount = Math.max(0, contextCount - runtimeGoneContexts);
            if (pipeCompatibleCounted) {
              report.compatible--;
              pipeCompatibleCounted = false;
            }
            acceptedContexts.delete(pipePath);
          } else if (error.reason === 'protocol_incompatible' && pipeCompatibleCounted) {
            report.compatible--;
            pipeCompatibleCounted = false;
          }
          failed(error, 'list_threads', pipeErrors, err => { pipeLastError = err; }, markPipeIncompatible);
          // Every context on a stalled app waits for the same stuck tool execution, so trying the
          // pipe's other contexts only multiplies the wait. A cut wait means the budget is spent.
          if (waited || handlerStall || error.code === 'ENDPOINT_GONE' || error.rpcCode === -32601 ||
              error.reason === 'access_denied' || error.reason === 'protocol_incompatible') break;
        }
      }
      if (!pipeSucceeded && targetId && accepted && pipeTimedOut && !pipeGone && acceptedContexts.get(pipePath) === accepted) {
        acceptedFallback ??= { result: { host: { pipePath, threadId: accepted }, catalog, report }, markPipeCompatible };
      }
      if (!pipeSucceeded && pipeErrors.length) {
        report.errors.push(...pipeErrors);
        if (pipeLastError && (report.lastError?.rpcCode !== -32000 || pipeLastError.rpcCode === -32000)) {
          report.lastError = pipeLastError;
        }
      }
    }
    report.livePipeCount = Math.max(0, livePipes.size - runtimeGone);
    report.contextCount = Math.max(0, contextCount - runtimeGoneContexts);
    throwIfStopped(signal);
    if (collect && chosen) {
      const rows = [...listed.values()];
      return {
        ...chosen,
        chats: [...rows.filter(row => pinnedIds.has(row.thread_id)).slice(0, MAX_CODEX_CHAT_LIMIT),
          ...rows.filter(row => !pinnedIds.has(row.thread_id)).slice(0, limit)],
      };
    }
    const survivingPipes = livePipes.size - runtimeGone;
    if (targetId && survivingPipes > 1) {
      if (fallbackCandidate || empty) throw failure('Could not verify which Desktop instance knows the selected thread. Check the intended task before retrying.', 'route_unverified');
      return { report };
    }
    if (targetId && survivingPipes === 1) {
      if (fallbackCandidate) return fallbackCandidate;
      if (acceptedFallback && !empty) {
        acceptedFallback.markPipeCompatible();
        return acceptedFallback.result;
      }
    }
    return empty ?? { report };
  } finally {
    annotateDiag({
      counts: {
        live: report.livePipeCount,
        contexts: report.contextCount,
        gone: report.gone,
        stalled: report.stalled,
        unchecked: report.unchecked,
        incompatible: report.incompatible,
        ...(catalogCacheHit ? { cache_hit: true } : {}),
      },
      ...(typeof report.lastError?.rpcCode === 'number' ? { rpc_code: report.lastError.rpcCode } : {}),
    });
  }
}

function formatSec(ms) {
  return (Math.max(0, ms) / 1000).toFixed(1);
}

// A confirmed handler failure takes precedence over a missing reply on another pipe.
const handlerStalled = report => report?.lastError?.rpcCode === -32000;

function desktopPhaseSummary(report, { factsOnly = false } = {}) {
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const countsParts = [];
  if (Number.isInteger(report.livePipeCount) && report.livePipeCount > 0) {
    countsParts.push(plural(report.livePipeCount, 'live pipe'));
  }
  if (Number.isInteger(report.contextCount) && report.contextCount > 0) {
    countsParts.push(plural(report.contextCount, 'context'));
  }
  const countsText = countsParts.length ? `; ${countsParts.join(', ')}` : '';
  const timeout = report.lastTimeout;
  const err = report.lastError;
  const hasHandlerStall = handlerStalled(report);

  // In bridge_doctor check details (factsOnly), append phase detail for stalled pipes or -32000
  // handler stalls only (strictly factual, zero repair verbs), keeping simple gone/incompatible/
  // budget-cut check lines concise and exact.
  if (factsOnly && !report.stalled && !hasHandlerStall) return '';

  const timing = entry => Number.isFinite(entry.elapsedMs) ? ` after ${formatSec(entry.elapsedMs)} s` : '';
  const timeoutDetail = timeout && `${timeout.rpc} ${timeout.wrote ? 'reply' : 'connect'} timeout${timing(timeout)}`;
  if (hasHandlerStall) {
    const other = timeoutDetail ? `; ${timeoutDetail}` : '';
    return ` (Phase: ${err.rpc} returned RPC error -32000${timing(err)} — Codex Desktop app-tools handler stalled${other}${countsText}.)`;
  }
  if (timeoutDetail && (report.stalled || report.unchecked || !err)) {
    return ` (Phase: ${timeoutDetail}${countsText}.)`;
  }
  if (err) {
    if (typeof err.rpcCode === 'number') {
      return ` (Phase: ${err.rpc} returned RPC error ${err.rpcCode}${timing(err)}${countsText}.)`;
    }
    const codePart = err.errCode && err.errCode !== 'ENOENT' ? `, ${err.errCode}` : '';
    return ` (Phase: ${err.rpc} failed (${err.reason}${codePart})${timing(err)}${countsText}.)`;
  }
  return '';
}

/** The most actionable observed cause with its one repair, then the other observations as plain
 * facts, so a stale record never hides a stalled app and no reader gets two competing steps (V08). */
function desktopFailure(report, { factsOnly = false } = {}) {
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  // No Desktop response identifies a removed task. Describe the failed operation, not an inferred cause.
  const failedRequests = (report.errors ?? []).filter(reason => reason !== 'access_denied').length;
  const discoveryFailure = [failedRequests, 'Codex Desktop failed the discovery request. Restart Codex Desktop, then retry the same call.',
    `${plural(failedRequests, 'discovery request')} failed`];
  const causes = [
    [report.stalled, 'Codex Desktop is running but did not answer in time. Retry the same call.',
      `${plural(report.stalled, 'saved endpoint')} did not answer in time`],
    [report.unchecked, `${plural(report.unchecked, 'saved endpoint record')} could not be checked within ${report.budgetMs / 1000} s. Retry the same call.`,
      `${plural(report.unchecked, 'saved endpoint record')} could not be checked ${factsOnly ? `within ${report.budgetMs / 1000} s` : 'in time'}`],
    [report.incompatible, 'Codex Desktop does not offer local discovery and message tools this bridge can use. Check that its app tools are enabled.',
      `${plural(report.incompatible, 'endpoint')} lacked compatible local tools`],
    [report.errors?.includes('access_denied'), 'Access to a registered Desktop endpoint was denied. Check authorization before sending.', 'access to a registered endpoint was denied'],
    discoveryFailure,
    [report.gone, `${plural(report.gone, 'Codex Desktop endpoint')} ${report.gone === 1 ? 'is' : 'are'} not present. Open a Codex Desktop task with the bridge enabled; its bridge server registers the current endpoint when it starts.`,
      `${plural(report.gone, 'endpoint')} ${report.gone === 1 ? 'is' : 'are'} not present`],
  ].filter(([count]) => count);
  const phaseDetail = desktopPhaseSummary(report, { factsOnly });
  if (factsOnly) return causes.length ? `Codex Desktop: ${causes.map(cause => cause[2]).join('; ')}.${phaseDetail}`
    : 'No saved Codex Desktop endpoint has a usable task context.';
  if (!causes.length) return 'No saved Codex Desktop endpoint has a usable task context. Open a Codex Desktop task with the bridge enabled.';
  const primary = handlerStalled(report) ? discoveryFailure : causes[0];
  const others = causes.filter(cause => cause !== primary).map(cause => cause[2]);
  return `${primary[1]}${others.length ? ` Also observed: ${others.join('; ')}.` : ''}${phaseDetail}`;
}

/** Why no Desktop endpoint worked: an app that did not answer in time is unverified, not gone (F07). */
function desktopReason(report) {
  if (handlerStalled(report)) return report.lastError.reason;
  if (report.stalled || report.unchecked) return 'route_unverified';
  if (report.incompatible) return 'protocol_incompatible';
  return (report.errors ?? []).find(reason => reason !== 'route_unavailable') ?? 'route_unavailable';
}

async function desktopRoute(who, config, signal, options) {
  throwIfStopped(signal);
  if (who?.kind === 'codex' && who.transport === 'desktop') return { host: { pipePath: who.pipePath, threadId: who.threadId } };
  let hosts;
  try {
    hosts = await getCodexHosts({ stateDir: config.stateDir, signal });
  } catch (error) {
    throwIfStopped(signal);
    if (error.code === 'HOST_CHANGED') throw failure('Saved Codex endpoint records changed during discovery. Retry the same call.', 'route_unverified');
    throw failure('Saved Codex Desktop endpoint records are malformed or unreadable.', 'state_unavailable');
  }
  if (hosts.length === 0) throw failure('No Codex Desktop registration is in this bridge’s state directory. Open a Codex Desktop task with the bridge enabled, then retry.', 'route_unavailable');
  const selected = await selectDesktopHost(hosts, config, signal, options);
  throwIfStopped(signal);
  if (!selected.host) throw failure(desktopFailure(selected.report), desktopReason(selected.report));
  return selected;
}

function publicThread({ thread_id, title = '', status = 'unknown', cwd = '', host_id, source }) {
  return { id: thread_id, app: 'codex', title, status, cwd, source, host_id };
}

// Operations
export async function list(args, context, config) {
  const signal = context.signal;
  const who = context.who;
  const limit = args.limit || 30;
  const ssh = sshHost(config);
  if (ssh) {
    return {
      app: 'codex',
      conversations: (await listCodexChats({ ...ssh, limit, signal })).map(chat => publicThread({ ...chat, source: 'ssh' })),
      warnings: [],
    };
  }
  // Desktop and daemon discovery are independent; the merge keeps Desktop first (O03).
  const [desktop, terminal] = await Promise.allSettled([
    (async () => {
      // The listing itself proves the context; a separate one-chat probe would double the wait.
      const found = await desktopRoute(who, config, signal, { limit, collect: true });
      if (found.chats) return found;
      const timeouts = { ...DESKTOP_TIMEOUTS, ...(config.desktop ?? {}) };
      const deadline = Math.min(monotonicNow() + timeouts.budgetMs, deadlineOf(signal) ?? Infinity);
      const read = createDesktopReader(signal, deadline);
      let catalog = getCachedCatalog(found.host.pipePath);
      if (!catalog) {
        catalog = await read('tools/list', timeouts.catalogMs, attempt =>
          listCodexTools(found.host.pipePath, {
            signal: attempt.signal,
            timeoutMs: attempt.timeoutMs,
            connectTimeoutMs: timeouts.connectMs,
          }));
        if (desktopCompatible(catalog)) setCachedCatalog(found.host.pipePath, catalog);
        else evictCachedCatalog(found.host.pipePath);
      }
      try {
        return {
          report: { incompatible: desktopCompatible(catalog) ? 0 : 1 },
          chats: await read('list_threads', timeouts.listMs, attempt =>
            listCodexChats({
              pipePath: found.host.pipePath,
              contextThreadId: found.host.threadId,
              limit,
              signal: attempt.signal,
              catalog,
              timeoutMs: attempt.timeoutMs,
              connectTimeoutMs: timeouts.connectMs,
            })),
        };
      } catch (error) {
        if (shouldEvictCatalog(error)) evictCachedCatalog(found.host.pipePath);
        throw error;
      }
    })(),
    daemonInquiry(config, signal, (connection, attempt) =>
      listTerminalThreads(connection, { limit, signal: attempt.signal, timeoutMs: attempt.timeoutMs }),
    { optional: true, attemptMs: OPTIONAL_DAEMON_LIST_ATTEMPT_MS, budgetMs: OPTIONAL_DAEMON_LIST_BUDGET_MS }),
  ]);
  throwIfStopped(signal);
  if (desktop.status === 'rejected' && desktop.reason?.code === 'BRIDGE_DEADLINE') throw desktop.reason;
  if (terminal.status === 'rejected' && terminal.reason?.code === 'BRIDGE_DEADLINE') throw terminal.reason;
  const warnings = [];
  const issues = [];
  let chats = [];
  if (desktop.status === 'fulfilled') {
    chats = desktop.value.chats.map(chat => ({ ...chat, source: 'desktop' }));
    if (desktop.value.report?.incompatible) {
      warnings.push('A registered Desktop cannot accept a host-pinned send. Its readable local chats can still be listed.');
      issues.push({ source: 'desktop', reason: 'protocol_incompatible' });
    }
    const errors = [...new Set(desktop.value.report?.errors)];
    const handlerFailure = handlerStalled(desktop.value.report);
    if (errors.length) {
      warnings.push(handlerFailure ? `The local chat list may be incomplete. ${desktopFailure(desktop.value.report)}`
        : 'Some registered Desktop discovery requests failed; the local chat list may be incomplete.');
      for (const reason of errors) issues.push({ source: 'desktop', reason });
    }
    // A saved endpoint that could not be checked may be a running app with more chats.
    if (desktop.value.report?.stalled || desktop.value.report?.unchecked) {
      if (!handlerFailure) warnings.push('Some saved Codex Desktop endpoints did not answer in time, so Desktop chats may be missing. Retry the same call.');
      issues.push({ source: 'desktop', reason: 'route_unverified' });
    }
  } else {
    warnings.push(`Codex Desktop unavailable: ${desktop.reason.message}`);
    issues.push({ source: 'desktop', reason: (!desktopHandlerStalled(desktop.reason) && desktop.reason.inconclusive) ? 'route_unverified' : transportReason(desktop.reason, signal) });
  }
  let diagWarnings = warnings.length;
  let diagIssues = issues.length;
  if (terminal.status === 'fulfilled') {
    // Source names describe discovery transports, not the thread's current client.
    // Retain the Desktop title and metadata when both transports list the same ID.
    const desktopIds = new Set(chats.map(chat => chat.thread_id));
    chats = [...chats, ...terminal.value.filter(chat => !desktopIds.has(chat.thread_id))];
    if (terminal.value.damaged) {
      warnings.push('Some Codex terminal sessions were omitted because the daemon returned entries without a usable ID or with an unsupported status.');
      issues.push({ source: 'terminal', reason: 'protocol_incompatible' });
      diagWarnings++;
      diagIssues++;
    }
  } else {
    const reportWarning = shouldReportTerminalUnavailable(terminal.reason, desktop.status === 'fulfilled');
    if (reportWarning) warnings.push(`Codex terminal sessions unavailable: ${terminal.reason.message}`);
    issues.push({ source: 'terminal', reason: terminal.reason.inconclusive ? 'route_unverified' : transportReason(terminal.reason) });
    const expectedSkip = desktop.status === 'fulfilled' && isExpectedOptionalDaemonSkip(terminal.reason, config.env);
    if (!expectedSkip) {
      if (reportWarning) diagWarnings++;
      diagIssues++;
    }
  }
  if (desktop.status === 'rejected' && terminal.status === 'rejected') {
    throw failure(warnings.join(' '), issues[0]?.reason ?? transportReason(desktop.reason));
  }
  const result = { app: 'codex', conversations: chats.map(publicThread), warnings, ...(issues.length ? { issues } : {}) };
  Object.defineProperty(result, DIAG_LIST_COUNTS, { value: { warnings: diagWarnings, issues: diagIssues } });
  return result;
}

export function validateSend(args, _context, config) {
  if (typeof args.target_id !== 'string' || !args.target_id.trim()) {
    throw failure('An explicit Codex thread ID is required.', 'invalid_argument');
  }
  const targetThreadId = normalizeCodexThreadId(args.target_id);
  const ssh = sshHost(config);
  const transport = args.transport ?? 'auto';
  if (ssh && !['auto', 'ssh'].includes(transport)) {
    throw failure('This bridge is pinned to the configured SSH host. Use auto or ssh transport; local Desktop and terminal routes are not selected from this configuration.', 'invalid_argument');
  }
  if (!ssh && transport === 'ssh') {
    throw failure('SSH delivery requires MULTI_AGENT_BRIDGE_SSH_HOST on macOS.', 'invalid_argument');
  }
  if (!ssh && !['auto', 'desktop', 'terminal'].includes(transport)) {
    throw failure('Invalid Codex transport. Choose auto, desktop, or terminal.', 'invalid_argument');
  }
  return {
    to: { kind: 'codex', id: targetThreadId, ...(ssh ? { host_id: `ssh:${ssh.sshHostAlias}` } : {}) },
    draftExtra: { requestedTransport: transport },
    ssh,
    transport,
  };
}

export async function deliver({ target, route, messageId, message, who, config, signal, senderProvider, commit = fn => fn() }) {
  // A loaded terminal thread's routing connection is kept for its send, and always closed here (O02).
  const held = { connection: null, closed: false };
  try {
    setCallPhase(signal, 'route');
    const terminalTarget = !target.ssh ? await resolveTerminalTarget(route.to.id, target.transport, config, signal, held) : false;
    const desktop = !target.ssh && !terminalTarget
      ? await desktopRoute(who, config, signal, { targetId: route.to.id, limit: MAX_CODEX_CHAT_LIMIT }) : null;
    setCallPhase(signal, 'precheck');
    const host = target.ssh || desktop?.host || null;
    const peerText = terminalTarget || target.ssh
      ? codexPeerContent({
          fromKind: route.from.kind,
          fromId: route.from.id,
          fromModel: who.dshModel,
          bridgeMessageId: messageId,
          body: message,
          remote: Boolean(target.ssh),
          replyHint: typeof who.replyHint === 'string' ? who.replyHint : '',
        })
      : undefined;
    // Refuse before recordMessage reserves the ID, so a message that can never be sent does not spend it as failed.
    const targetRefused = terminalTarget?.queueRoute && queueTargetRefusal(route.to.id);
    if (targetRefused) throw failure(targetRefused, 'invalid_argument');
    const queueRefused = terminalTarget?.queueRoute ? queueRefusal(peerText) : null;
    if (queueRefused) throw queueRefused;

    return await commit(async () => {
      if (terminalTarget) {
        let sent;
        try {
          if (terminalTarget.queueOnly) throw new TerminalNotLoadedError('The daemon is unavailable for this explicit terminal route.');
          setCallPhase(signal, 'precheck');
          const plan = await terminalPlan(held, config, route.to.id, signal);
          setCallPhase(signal, 'dispatch');
          sent = await submitAppServerInput(held.connection, { ...plan, text: peerText, messageId, signal });
        } catch (error) {
          // Thrown before anything is written, so the queue fallback can never double-deliver. An explicit
          // terminal route also queues when the daemon went away before the input was written (Q03).
          const unwritten = error instanceof TerminalNotLoadedError ||
            (terminalTarget.allowQueue && error instanceof DaemonUnavailableError && !error.deliveryUnknown);
          if (!unwritten) throw error;
          if (!terminalTarget.allowQueue) throw failure(`The selected Codex session left the daemon before sending. No message was sent. ${explicitRouteAdvice}`, 'target_unavailable', { retry: 'new_id' });
          setCallPhase(signal, 'dispatch');
          sent = await queueToTerminalThread({
            threadId: route.to.id,
            text: peerText,
            env: config.env,
            signal,
            ...(config.queue ?? {}),
          });
        }
        return {
          status: 'written',
          method: sent.method,
          ...(sent.turnId ? { turn_id: sent.turnId } : {}),
          ...(sent.queueId ? { queue_id: sent.queueId } : {}),
          acknowledged: false,
        };
      }
      if (target.ssh) {
        const delivered = await sendToCodex({ ...target.ssh, threadId: route.to.id, message: peerText, messageId, signal });
        return { ...delivered, host_id: route.to.host_id };
      }
      let fromHeader;
      const explicitHint = typeof who.replyHint === 'string' && who.replyHint.trim()
        ? `; ${sanitizeSingleLine(who.replyHint, 200, '').replace(/\.$/, '')}`
        : '';
      if (who.kind === 'claude') {
        const entrypoint = who.endpoint.entrypoint;
        const client = ['claude-desktop', 'claude-desktop-3p'].includes(entrypoint)
          ? 'Claude Desktop' : entrypoint === 'claude-vscode' ? 'Claude Code VS Code' : 'Claude Code CLI';
        fromHeader = `[From ${client} session ${quoted(route.from.id)}; bridge message ${quoted(messageId)}${explicitHint}]`;
      } else if (who.kind === 'antigravity') {
        fromHeader = `[From Antigravity conversation ${quoted(route.from.id)}; bridge message ${quoted(messageId)}${explicitHint}]`;
      } else {
        const name = senderProvider?.displayName ?? (who.kind === 'opencode' ? 'OpenCode' : who.kind);
        fromHeader = `[From ${name} session ${quoted(route.from.id)}; bridge message ${quoted(messageId)}${modelHeader(who)}${explicitHint}]`;
      }
      const notice = collaboratorNotice(fromHeader, message);
      const canonicalPipe = canonicalLocalSocket(host.pipePath) ?? host.pipePath;
      try {
        await sendToCodex({
          pipePath: host.pipePath,
          contextThreadId: host.threadId,
          catalog: desktop.catalog ?? getCachedCatalog(host.pipePath),
          threadId: route.to.id,
          message: notice,
          signal,
          connectTimeoutMs: config.desktop?.connectMs ?? DESKTOP_TIMEOUTS.connectMs,
        });
      } catch (error) {
        if (shouldEvictCatalog(error)) evictCachedCatalog(host.pipePath);
        if (!desktopInterrupted(error) && acceptedContexts.get(canonicalPipe) === host.threadId) {
          acceptedContexts.delete(canonicalPipe);
        }
        throw error;
      }
    });
  } finally {
    held.closed = true;
    held.connection?.close();
    held.connection = null;
  }
}

export async function doctor(context, config, state = {}) {
  const { who, signal = context.signal } = state;
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const found = { acceptedContext: false, daemonReachable: false, terminalSessions: 0 };
  const outbound = Boolean(who && who.kind !== 'codex');
  let diagnosis;
  if (config.platform === 'darwin') {
    let ssh;
    try { ssh = sshHost(config); } catch {
      // macOS reaches Codex only through the configured alias; no local transport is a fallback (S01).
      add('codex_registry', 'fail', 'No valid Codex SSH alias is configured on macOS.', 'setup_incomplete');
      if (outbound) diagnosis = { reason: 'setup_incomplete', next_action: 'Set MULTI_AGENT_BRIDGE_SSH_HOST to a valid SSH configuration alias.' };
      return { checks, ...found, reachable: false, diagnosis };
    }
    add('codex_registry', 'pass', 'The configured SSH route does not use the local Desktop registry or daemon.');
    try {
      const chats = await listCodexChats({ ...ssh, limit: 50, signal, timeoutMs: 6000 });
      add('codex_tools', 'pass', 'The configured SSH host accepts public app-server discovery.');
      found.acceptedContext = chats.length > 0;
      add('codex_context', found.acceptedContext ? 'pass' : 'warning', found.acceptedContext
        ? 'The configured SSH host has a loaded chat that can receive messages.'
        : 'No eligible chat was found in the bounded loaded-chat catalog.', 'target_unavailable');
    } catch (error) {
      throwIfStopped(signal);
      const slow = error.reason === 'route_unverified';
      const reason = error.reason ?? 'route_unavailable';
      add('codex_tools', slow ? 'warning' : 'fail', doctorFact(String(error.message)).slice(0, 300), reason);
      // Only a verified connection blocker applies to direct sends too. Catalog results prove no more.
      if (outbound && error.nextAction) diagnosis = { reason, next_action: error.nextAction };
      add('codex_context', slow ? 'warning' : 'fail', 'SSH discovery did not complete. No local Codex transport was attempted.', reason);
    }
    return { checks, ...found, reachable: found.acceptedContext, diagnosis };
  }
  let hosts = [];
  try {
    hosts = await getCodexHosts({ stateDir: config.stateDir, signal });
    const present = localSocketPresence();
    const states = hosts.map(host => present(host.pipePath));
    const existing = states.filter(value => value === true).length;
    const missing = states.filter(value => value === false).length;
    // Present, missing and unverified are separate observations: a name the directory lookup cannot
    // check is not evidence of a live endpoint, and a missing one does not prove an earlier launch (E05).
    add('codex_registry', existing ? 'pass' : 'warning', !hosts.length
      ? 'No Codex Desktop registration is in this bridge’s state directory.'
      : `Saved Codex Desktop registrations: ${existing} present, ${missing} missing, ${hosts.length - existing - missing} unverified by directory lookup.`,
    existing === 0 && states.includes(undefined) ? 'route_unverified' : 'route_unavailable');
  } catch (error) {
    throwIfStopped(signal);
    if (error.code === 'HOST_CHANGED') add('codex_registry', 'warning', 'Saved Codex endpoint records changed during the check.', 'route_unverified');
    else add('codex_registry', 'fail', 'Saved Codex endpoint records are malformed or unreadable.', 'state_unavailable');
  }
  const current = who?.kind === 'codex' && who.transport === 'desktop' ? { pipePath: who.pipePath, threadId: who.threadId }
    : !who && config.env.CODEX_APP_TOOLS_PIPE_PATH ? { pipePath: config.env.CODEX_APP_TOOLS_PIPE_PATH, threadId: config.env.CODEX_THREAD_ID } : null;
  // The daemon listing, the version read and the Desktop probe are independent; run them together
  // and report them in the usual order (O03).
  const [daemon, versions, desktop] = await Promise.all([
    daemonInquiry(config, signal, (connection, attempt) =>
      listTerminalThreads(connection, { limit: 50, signal: attempt.signal, timeoutMs: attempt.timeoutMs }), { budgetMs: DOCTOR_DAEMON_BUDGET_MS, optional: true })
      .then(threads => ({ threads }), error => ({ error })),
    readDaemonVersions({ env: config.env, signal, timeoutMs: 2000, ...(config.daemonVersion ?? {}) }),
    // A slower Desktop build needs >10 s so Electron's internal 10 s -32000 handler timeout is
    // observed accurately instead of clipped early. Doctor always bypasses the catalog cache.
    // A Desktop caller lists through its own pipe and context, even when another registration works.
    selectDesktopHost(current && who ? [current] : [current, ...hosts],
      { ...config, desktop: { connectMs: 3_000, catalogMs: 11_000, listMs: 12_000, budgetMs: 15_000, ...config.desktop } },
      signal,
      { bypassCatalogCache: true }),
  ]);
  throwIfStopped(signal);
  if (daemon.error?.code === 'BRIDGE_DEADLINE') throw daemon.error;
  if (daemon.threads) {
    found.terminalSessions = daemon.threads.filter(thread => ['idle', 'active'].includes(thread.status)).length;
    found.daemonReachable = true;
    add('codex_daemon', 'pass', found.terminalSessions
      ? 'The Codex daemon is reachable and lists stored Codex sessions. Their current client is not implied by discovery.'
      : 'The Codex daemon is reachable, but no eligible loaded session was found in its bounded catalog.');
  } else {
    const { error } = daemon;
    const unverified = error.inconclusive || error.code === 'DAEMON_TIMEOUT';
    const detail = unverified ? 'The Codex daemon did not answer in time.'
      : error.message === NOT_RUNNING_MESSAGE ? 'No Codex daemon is running.'
      : /native Codex \.exe/.test(error.message) ? 'The configured executable is not a native Codex .exe.'
      : /executable was not found/i.test(error.message) ? 'The Codex executable was not found.'
      : /^Codex terminal support is disabled/.test(error.message) ? 'Codex terminal support is disabled.'
      : 'Codex daemon discovery is unavailable.';
    add('codex_daemon', 'warning', detail, unverified ? 'route_unverified' : 'route_unavailable');
  }
  if (versions) {
    const differ = versions.cli && versions.server && versions.cli !== versions.server;
    add('codex_versions', differ ? 'warning' : 'pass',
      `Codex CLI ${versions.cli ?? 'unknown'}, daemon ${versions.server ?? 'unknown'}.`,
      'version_mismatch');
  }
  const { host, report } = desktop;
  found.acceptedContext = Boolean(host);
  const codexStatus = passed => passed ? 'pass' : report.stalled || report.unchecked || found.daemonReachable ? 'warning' : 'fail';
  const desktopIssue = desktopReason(report);
  const desktopFacts = desktopFailure(report, { factsOnly: true });
  add('codex_tools', codexStatus(report.compatible > 0), report.compatible
    ? 'Codex exposes compatible discovery and message tool schemas.' : desktopFacts, desktopIssue);
  add('codex_context', codexStatus(found.acceptedContext), found.acceptedContext
    ? 'Codex accepted a registered context for read-only chat discovery.' : desktopFacts, desktopIssue);
  // An offline daemon still allows the explicit CLI queue. Only a shared executable/setting
  // failure rules out both CLI routes; an empty/slow catalog cannot do so.
  if (outbound && !host && daemon.error?.terminalUnavailable && desktopIssue !== 'route_unverified') {
    const registry = checks.find(check => check.name === 'codex_registry');
    if (registry.status === 'fail') {
      diagnosis = { reason: registry.reason, next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' };
    } else if (registry.reason !== 'route_unverified' && desktopIssue === 'protocol_incompatible' && !report.errors.length) {
      diagnosis = { reason: desktopIssue, next_action: 'Check that Codex Desktop exposes the bridge’s supported app tools.' };
    } else if (registry.reason !== 'route_unverified' && desktopIssue === 'route_unavailable') {
      diagnosis = { reason: desktopIssue, next_action: 'Run bridge_doctor from an open Codex Desktop task with the bridge enabled to register its endpoint.' };
    } else if (handlerStalled(report)) {
      diagnosis = { reason: desktopIssue, next_action: 'Restart Codex Desktop, then retry the same call.' };
    }
  }
  const reachable = found.acceptedContext || (found.daemonReachable && found.terminalSessions > 0);
  return { checks, ...found, reachable, diagnosis };
}

// Standardized provider export
export const codexProvider = Object.freeze({
  id,
  displayName,
  direction,
  issueSources,
  maxListLimit,
  listRequiresCaller: true,
  ledgerId,
  senderEndpoint,
  senderLabel,
  clientName,
  classifyError,
  list,
  validateSend,
  deliver,
  doctor,
});

export default codexProvider;
