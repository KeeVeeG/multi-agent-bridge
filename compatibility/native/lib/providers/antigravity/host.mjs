// Ephemeral TLS 1.2 PSK local host server and dual-mode client for Antigravity.
// ANTIGRAVITY_CSRF_TOKEN and ANTIGRAVITY_LS_ADDRESS are held in memory only and NEVER persisted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { beforeWrite, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { isLocalAbsolutePath } from '../../child-env.mjs';
import { annotateDiag, currentTraceId, diagSpan, hashRef, runOutsideDiagContext, runWithDiagContext } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { REASONS, failure, reasonOf } from '../../outcome.mjs';
import { ensureStateDirectory } from '../../state-directory.mjs';
import { isWindowsSharingError, readBoundedJson, replaceTextSync, waitForSharingRetry } from '../../state-files.mjs';
import { processAlive, withStateLockAsync } from '../../state-lock.mjs';
import { defaultStateDir } from '../../store.mjs';
import { resolveAntigravityExecutable } from './binary.mjs';
import {
  backfillAntigravityDiskIndex,
  createAntigravityListState,
  getAntigravityConversationDirect,
  getAntigravityConversationRecord,
  listAntigravityConversationsDirect,
  probeAntigravityLsHealth,
  sendAntigravityMessageDirect,
  validateCsrfToken,
  validateLoopbackAddress,
} from './client.mjs';

const runtimeVersion = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const VERSION_TOKEN_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const validVersion = value => (typeof value === 'string' && VERSION_TOKEN_RE.test(value) ? value : null);
const hostRuntimeVersion = validVersion(runtimeVersion.split('+')[0]) ?? runtimeVersion;
const MAX_BG_BATCHES_PER_CYCLE = 40;
const CALLER_GET_TIMEOUT_MS = 6_000;
const LIST_HOST_TIMEOUT_MS = 15_000;
const LIST_GROUP_HEADROOM_MS = 250;
const LIST_GROUP_MIN_REM_MS = 500;
const HOST_FILE = 'antigravity-host.json';
const LS_EXITED_FILE = 'ls-exited.json';
const MAX_LS_EXITED_BYTES = 512;
const MAX_HOST_BYTES = 16_384;
const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../../../config/mcp-source.json', import.meta.url);
const MAX_HOSTS = 32;
const MAX_REQUEST_BYTES = 512 * 1024;
const EXPECT_CONTINUE_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const HOST_ADDR = '127.0.0.1';
const TLS_TRANSPORT = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
  ciphers: 'PSK-AES128-GCM-SHA256',
  secureOptions: crypto.constants.SSL_OP_NO_TICKET,
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{32}$/;
const LS_KEY_RE = /^[0-9a-f]{16}$/;
const TRACE_ID_RE = /^[0-9a-f]{16}$/;

// Source checkouts can lack a staged config. Once found, its pins must be readable and valid.
export function readAntigravityHostPins(configUrl = STAGED_MCP_CONFIG_URL) {
  const invalid = () => new Error('Invalid staged MCP config.');
  let found = false;
  try {
    const file = configUrl instanceof URL ? fileURLToPath(configUrl) : String(configUrl);
    const parent = fs.lstatSync(path.dirname(file));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw invalid();
    const until = performance.now() + 350;
    let attempts = 0;
    const checks = {
      found: () => { found = true; },
      validate: value => value,
      invalid(phase) {
        if (phase === 'open' || phase === 'read') return hostChanged('Staged MCP config changed while reading it.');
        return invalid();
      },
    };
    let config;
    for (;;) {
      attempts++;
      try {
        config = readBoundedJson(file, MAX_CONFIG_BYTES, checks);
        break;
      } catch (error) {
        const changed = error.code === 'HOST_CHANGED' || (error.code === 'ENOENT' && found);
        const sharing = isWindowsSharingError(error);
        if (changed) {
          const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 10) : until;
          if (retryChanged(retryUntil)) continue;
        } else if (sharing) {
          const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
          if (waitForSharingRetry(error, retryUntil)) continue;
        }
        throw error;
      }
    }
    const server = config?.mcpServers?.['multi-agent-bridge'];
    if (!server || typeof server !== 'object' || Array.isArray(server)) throw invalid();
    const { env = {} } = server;
    if (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(value =>
      typeof value !== 'string' || value.includes('${') || /[\r\n\0]/.test(value))) throw invalid();
    for (const key of ['MULTI_AGENT_BRIDGE_STATE_DIR', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN']) {
      if (env[key] !== undefined && !isLocalAbsolutePath(env[key])) throw invalid();
    }
    return env;
  } catch (error) {
    if (!found && error.code === 'ENOENT') return {};
    throw invalid();
  }
}

function readIncomingTrace(req) {
  const raw = req?.headers?.['x-bridge-trace-id'];
  return typeof raw === 'string' && TRACE_ID_RE.test(raw) ? raw : undefined;
}

function isTlsError(error) {
  if (!error) return false;
  const code = typeof error.code === 'string' ? error.code : '';
  if (code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_')) return true;
  if (typeof error.library === 'string' && /ssl|tls/i.test(error.library)) return true;
  return /\b(?:tls|ssl|psk|handshake|alert)\b/i.test(String(error.message ?? ''));
}
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const NO_LIVE_HOST_MESSAGE = 'No live Antigravity host is registered in this bridge’s state directory. In Antigravity App, enable multi-agent-bridge-host under "sidecars" in ~/.gemini/config/config.json and restart; in Antigravity IDE, App, or CLI, start node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from an Antigravity chat shell.';
const hasReason = reason => typeof reason === 'string' && Object.hasOwn(REASONS, reason);
const SAFE_ERR_CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SAFE_ENDPOINTS = new Set(['/health', '/list', '/get', '/send']);
const VALID_TARGET_STATUSES = new Set(['idle', 'running', 'cancelling', 'unknown']);

function formatElapsedSeconds(ms) {
  const sec = Math.max(0, Number.isFinite(ms) ? ms / 1000 : 0);
  return `${sec.toFixed(1)} s`;
}

function safeErrCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return SAFE_ERR_CODE_RE.test(code) ? code : '';
}

function safeTargetStatusSuffix(targetStatus) {
  return typeof targetStatus === 'string' && VALID_TARGET_STATUSES.has(targetStatus)
    ? ` (target status: ${targetStatus})`
    : '';
}

function formatNoLiveHostMessage(deadCount = 0) {
  if (Number.isInteger(deadCount) && deadCount > 0) {
    const noun = deadCount === 1 ? 'registration' : 'registrations';
    return `${NO_LIVE_HOST_MESSAGE} (${deadCount} exited/stale host ${noun} in state; Antigravity or its Language Server may have restarted)`;
  }
  return `${NO_LIVE_HOST_MESSAGE} (no host registration file found)`;
}

export function computeLsKey(lsAddress, csrfToken) {
  const { address } = validateLoopbackAddress(lsAddress);
  return crypto.createHmac('sha256', String(csrfToken)).update(address).digest('hex').slice(0, 16);
}

function groupHostsByLsKey(hosts) {
  const groups = new Map();
  for (const host of hosts) {
    const key = host.lsKey ?? host.generation;
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(host);
  }
  // An older sidecar can still be alive after an in-place upgrade of the same LS.
  return [...groups.values()].map(group => group.sort((a, b) => Number(!!b.callerRoles) - Number(!!a.callerRoles)));
}

function parseUpdatedAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  return Date.parse(value);
}

function preferConversation(conv, existing) {
  if (!existing) return true;
  const incomingMs = parseUpdatedAtMs(conv.updated_at);
  const existingMs = parseUpdatedAtMs(existing.updated_at);
  return Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs > existingMs);
}

function mergeConversation(merged, conv) {
  if (!conv || typeof conv.conversation_id !== 'string') return;
  if (preferConversation(conv, merged.get(conv.conversation_id))) {
    merged.set(conv.conversation_id, conv);
  }
}

function sortMergedConversations(merged, limit) {
  const indexed = [...merged.values()].map((conv, index) => ({
    conv,
    index,
    updatedMs: parseUpdatedAtMs(conv.updated_at),
  }));
  indexed.sort((left, right) => {
    const leftFinite = Number.isFinite(left.updatedMs);
    const rightFinite = Number.isFinite(right.updatedMs);
    if (leftFinite && rightFinite) {
      if (right.updatedMs !== left.updatedMs) return right.updatedMs - left.updatedMs;
      return left.index - right.index;
    }
    if (leftFinite !== rightFinite) return leftFinite ? -1 : 1;
    return left.index - right.index;
  });
  return indexed.slice(0, limit).map(item => item.conv);
}

function pushIssue(issues, reason) {
  const safeReason = hasReason(reason) ? reason : 'route_unavailable';
  if (!issues.some(item => item.source === 'antigravity' && item.reason === safeReason)) {
    issues.push({ source: 'antigravity', reason: safeReason });
  }
}

function retryChanged(until) {
  const remaining = until - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuffer, 0, 0, Math.min(10, remaining));
  return true;
}

function hostChanged(message) {
  const error = new Error(message);
  error.code = 'HOST_CHANGED';
  return error;
}

function registryPaths(stateDir) {
  const directory = path.resolve(stateDir || defaultStateDir());
  return { directory, file: path.join(directory, HOST_FILE) };
}

function lsExitedMarkerPaths(stateDir) {
  const root = path.resolve(stateDir || defaultStateDir());
  const dir = path.join(root, 'antigravity-callers');
  return { root, dir, file: path.join(dir, LS_EXITED_FILE) };
}

function writeLsExitedMarker(stateDir, now = Date.now()) {
  const { root, dir, file } = lsExitedMarkerPaths(stateDir);
  checkDirectory(root);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  checkDirectory(dir);
  const exitedAt = Number.isSafeInteger(now) && now > 0 ? now : Math.max(1, Date.now());
  replaceTextSync(file, `${JSON.stringify({ schemaVersion: 1, exitedAt, reason: 'ls_unreachable' })}\n`);
}

function unlinkWithSharingRetry(targetPath, budgetMs) {
  const until = performance.now() + budgetMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
      if (waitForSharingRetry(error, retryUntil)) continue;
      throw error;
    }
  }
}

export function clearAntigravityHostLsExited(stateDir) {
  try {
    const { root, dir, file } = lsExitedMarkerPaths(stateDir);
    checkDirectory(root);
    checkDirectory(dir);
    unlinkWithSharingRetry(file, 250);
  } catch {
    // Best-effort cleanup; ENOENT or absent callers dir is normal.
  }
}

export function claimAntigravityHostLsExitedOnce({ stateDir } = {}) {
  const { root, dir, file } = lsExitedMarkerPaths(stateDir);
  try {
    checkDirectory(root);
    checkDirectory(dir);
  } catch {
    return false;
  }
  let parsed;
  try {
    parsed = readBoundedJson(file, MAX_LS_EXITED_BYTES, {
      invalid: () => new Error('Invalid ls-exited marker.'),
      validate(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid');
        if (value.schemaVersion !== 1 || value.reason !== 'ls_unreachable') throw new Error('Invalid');
        if (!Number.isSafeInteger(value.exitedAt) || value.exitedAt <= 0) throw new Error('Invalid');
        return value;
      },
    });
  } catch {
    return false;
  }
  if (!parsed) return false;
  const claimedPath = path.join(dir, `.used-ls-exited-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const until = performance.now() + 250;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      fs.renameSync(file, claimedPath);
      try { fs.unlinkSync(claimedPath); } catch { /* best effort */ }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
      if (waitForSharingRetry(error, retryUntil)) continue;
      return false;
    }
  }
}

function checkDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform !== 'win32' && typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw failure('Antigravity host registry must use a private real local state directory.', 'state_unavailable');
  }
}

function validateHostRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.schemaVersion !== 1) {
    throw failure('Invalid Antigravity host registry format.', 'state_unavailable');
  }
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) {
    throw failure('Antigravity host registry contains invalid PID.', 'state_unavailable');
  }
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535) {
    throw failure('Antigravity host registry contains invalid port.', 'state_unavailable');
  }
  if (typeof record.generation !== 'string' || !UUID_RE.test(record.generation)) {
    throw failure('Antigravity host registry contains invalid generation.', 'state_unavailable');
  }
  if (typeof record.token !== 'string' || !TOKEN_RE.test(record.token)) {
    throw failure('Antigravity host registry contains invalid PSK token.', 'state_unavailable');
  }
  if (!Number.isSafeInteger(record.publishedAt) || record.publishedAt <= 0) {
    throw failure('Antigravity host registry contains invalid timestamp.', 'state_unavailable');
  }
  if (record.lsKey !== undefined && (typeof record.lsKey !== 'string' || !LS_KEY_RE.test(record.lsKey))) {
    throw failure('Antigravity host registry contains invalid Language Server key.', 'state_unavailable');
  }
  return {
    schemaVersion: 1,
    pid: record.pid,
    port: record.port,
    generation: record.generation,
    token: record.token,
    publishedAt: record.publishedAt,
    ...(record.lsKey ? { lsKey: record.lsKey } : {}),
    ...(record.callerRoles === true ? { callerRoles: true } : {}),
  };
}

function validateRegistry(value) {
  const primary = validateHostRecord(value);
  if (value.hosts === undefined) return [primary];
  if (!Array.isArray(value.hosts) || value.hosts.length >= MAX_HOSTS) {
    throw failure('Invalid Antigravity host registry candidates.', 'state_unavailable');
  }
  return [primary, ...value.hosts.map(validateHostRecord)];
}

function readRawHosts({ stateDir, signal } = {}) {
  throwIfStopped(signal);
  const { directory, file } = registryPaths(stateDir);
  try {
    checkDirectory(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const until = performance.now() + 1000;
  let attempts = 0;
  let observedFile = false;
  const checks = {
    found: () => { observedFile = true; },
    validate: validateRegistry,
    invalid(phase) {
      if (phase === 'open') return hostChanged('Antigravity host registry changed while opening it.');
      if (phase === 'read') return hostChanged('Antigravity host registry changed while reading it.');
      if (phase === 'json') {
        return failure('Invalid Antigravity host registry JSON.', 'state_unavailable', { code: 'HOST_JSON_CORRUPT' });
      }
      return failure({
        entry: 'Antigravity host registry entry must be a bounded regular file.',
        size: 'Antigravity host registry exceeds its size limit.',
      }[phase], 'state_unavailable');
    },
  };
  const read = () => {
    throwIfStopped(signal);
    attempts++;
    try {
      return readBoundedJson(file, MAX_HOST_BYTES, checks);
    } catch (error) {
      const changed = error.code === 'HOST_CHANGED' || (error.code === 'ENOENT' && observedFile);
      if (changed || isWindowsSharingError(error)) {
        if (signal && (attempts <= 2 || performance.now() < until)) {
          throwIfStopped(signal);
          return delay(10, undefined, { signal }).then(read, e => { throwIfStopped(signal); throw e; });
        }
        const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + (changed ? 10 : 25)) : until;
        if (!signal && (changed ? retryChanged(retryUntil) : waitForSharingRetry(error, retryUntil))) return read();
        if (error.code === 'ENOENT') return [];
        throw failure('Antigravity host registry is temporarily busy; retry.', 'state_busy', {
          ...(typeof error.code === 'string' ? { code: error.code } : {}),
        });
      }
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  return read();
}

function splitLiveAndDeadHosts(raw) {
  const live = [];
  const dead = [];
  for (const host of raw) {
    if (processAlive(host.pid)) live.push(host);
    else dead.push(host);
  }
  live.sort((left, right) => right.publishedAt - left.publishedAt);
  dead.sort((left, right) => right.publishedAt - left.publishedAt);
  return { exists: raw.length > 0, live, dead };
}

export function inspectAntigravityHostRegistrySync({ stateDir } = {}) {
  return splitLiveAndDeadHosts(readRawHosts({ stateDir }));
}

async function inspectAntigravityHosts({ stateDir, signal } = {}) {
  const raw = await readRawHosts({ stateDir, signal });
  return splitLiveAndDeadHosts(raw);
}

export async function getAntigravityHosts({ stateDir, signal } = {}) {
  const { live } = await inspectAntigravityHosts({ stateDir, signal });
  return live;
}

function pickPriorityError(current, incoming) {
  if (!incoming) return current;
  if (!current) return incoming;
  const currentSpecific = Boolean(current.reason && current.reason !== 'route_unavailable');
  const incomingSpecific = Boolean(incoming.reason && incoming.reason !== 'route_unavailable');
  if (currentSpecific) return current;
  return incomingSpecific ? incoming : current;
}

async function probeHostsConcurrently(hosts, { signal, timeoutMs, isMatch }) {
  throwIfStopped(signal);
  if (hosts.length === 0) return { matched: null, fallbackHealth: null, lastError: null };
  const parentRem = remainingMs(signal);
  const effectiveTimeoutMs = hosts.length > 1 && Number.isFinite(parentRem) && parentRem > LIST_GROUP_MIN_REM_MS
    ? Math.min(Math.max(1, timeoutMs), Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(parentRem - LIST_GROUP_HEADROOM_MS)))
    : Math.max(1, timeoutMs);
  const probeController = new AbortController();
  const EARLY_STOP = Symbol('early_probe_stop');
  const onParentAbort = () => probeController.abort(signal.reason);
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
    if (signal.aborted) onParentAbort();
  }
  const outcomes = new Array(hosts.length).fill(null);
  let matched = null;
  const checkPriorityWinner = () => {
    if (matched || signal?.aborted) return;
    for (let i = 0; i < outcomes.length; i++) {
      const entry = outcomes[i];
      if (!entry) return;
      if (entry.ok && entry.matched) {
        matched = entry;
        probeController.abort(EARLY_STOP);
        return;
      }
    }
  };
  try {
    await Promise.all(hosts.map(async (host, index) => {
      try {
        const health = await requestAntigravityHost(host, '/health', {}, {
          signal: probeController.signal,
          deadlineSignal: signal,
          timeoutMs: effectiveTimeoutMs,
        });
        outcomes[index] = { ok: true, host, health, matched: Boolean(isMatch(health, host)) };
      } catch (error) {
        outcomes[index] = { ok: false, host, error };
      }
      checkPriorityWinner();
    }));
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (!probeController.signal.aborted) probeController.abort(EARLY_STOP);
  }
  throwIfStopped(signal);
  let fallbackHealth = null;
  let lastError = null;
  if (!matched) {
    for (const entry of outcomes) {
      if (!entry) continue;
      if (entry.ok) {
        if (entry.matched) {
          matched = entry;
          break;
        }
        fallbackHealth ??= entry.health;
      } else if (entry.error) {
        lastError = pickPriorityError(lastError, entry.error);
      }
    }
  }
  return { matched, fallbackHealth, lastError };
}

export async function findLiveAntigravityHostForLs({ stateDir, lsAddress, csrfToken, signal, timeoutMs = 10_000 } = {}) {
  throwIfStopped(signal);
  const { address } = validateLoopbackAddress(lsAddress);
  const validToken = validateCsrfToken(csrfToken);
  const lsKey = computeLsKey(address, validToken);
  const hosts = await getAntigravityHosts({ stateDir, signal });
  const matching = hosts.filter(host => host.lsKey === lsKey);
  const { matched } = await probeHostsConcurrently(matching, {
    signal,
    timeoutMs,
    isMatch: health => health?.ok === true && health.callerRoles === true && (health.lsReachable === true || health.lsReason === 'route_unverified'),
  });
  if (matched) {
    return { ...matched.host, version: validVersion(matched.health.version) };
  }
  return null;
}

function serializeHosts(records) {
  const candidates = records.slice(0, MAX_HOSTS);
  for (;;) {
    const primary = candidates[0];
    const serialized = `${JSON.stringify({ ...primary, hosts: candidates.slice(1) }, null, 2)}\n`;
    if (Buffer.byteLength(serialized) <= MAX_HOST_BYTES) return serialized;
    if (candidates.length === 1) throw failure('Antigravity host registry exceeds its size limit.', 'state_unavailable');
    candidates.pop();
  }
}

const MAX_DISCARD_BYTES = 2 * 1024 * 1024;

function sendOversizedJson(req, res, message) {
  if (res.destroyed || res.writableEnded) return;
  let discarded = 0;
  let resFinished = false;
  let reqEnded = req.complete;
  const socket = res.socket;
  const timer = setTimeout(() => socket?.destroy(), 1000);
  timer.unref?.();
  const clear = () => clearTimeout(timer);
  const maybeClose = () => {
    if (resFinished && reqEnded) socket?.end();
  };
  socket?.once('close', clear);
  req.on('data', chunk => {
    discarded += chunk.length;
    if (discarded > MAX_DISCARD_BYTES) socket?.destroy();
  });
  req.once('end', () => {
    reqEnded = true;
    maybeClose();
  });
  req.on('error', () => {});
  req.resume();
  const body = Buffer.from(JSON.stringify({
    ok: false,
    reason: 'invalid_argument',
    message,
    deliveryUnknown: false,
  }), 'utf8');
  res.once('finish', () => {
    resFinished = true;
    maybeClose();
  });
  // Omit Connection: close here so Node does not destroy the socket before req finishes draining,
  // avoiding client write EPIPE races on macOS while still closing on req end / cap / timeout.
  res.writeHead(413, {
    'Content-Type': 'application/json',
    'Content-Length': body.length,
  });
  res.end(body);
}

function sendJson(res, statusCode, payload) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': body.length,
    Connection: 'close',
  });
  res.end(body);
}

function statusForReason(reason) {
  if (reason === 'invalid_argument' || reason === 'queued_message_too_long' || reason === 'request_rejected') return 400;
  if (reason === 'access_denied') return 403;
  if (reason === 'target_unavailable') return 404;
  if (reason === 'route_unavailable' || reason === 'route_unverified') return 503;
  return 500;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_REQUEST_BYTES) {
        chunks.length = 0;
        finish(failure('Antigravity host request exceeded the body size limit.', 'invalid_argument', { httpStatus: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => finish(failure('Antigravity host request stream failed.', 'invalid_argument', { httpStatus: 400 })));
    req.on('end', () => {
      if (settled) return;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
      } catch {
        return finish(failure('Antigravity host request is not valid UTF-8.', 'invalid_argument', { httpStatus: 400 }));
      }
      let parsed;
      try {
        parsed = text.trim() ? JSON.parse(text) : {};
      } catch {
        return finish(failure('Antigravity host request is not valid JSON.', 'invalid_argument', { httpStatus: 400 }));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finish(failure('Antigravity host request body must be a JSON object.', 'invalid_argument', { httpStatus: 400 }));
      }
      finish(null, parsed);
    });
  });
}

export async function startAntigravityHostServer({
  stateDir,
  lsAddress,
  csrfToken,
  binary,
  env = process.env,
  signal,
  execFileImpl,
  unref = true,
  backgroundIndex = false,
  dedupLsKey = false,
  platform = process.platform,
} = {}) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied');
  }
  const parsedAddr = validateLoopbackAddress(lsAddress);
  validateCsrfToken(csrfToken);

  const generation = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex');
  const pskKey = Buffer.from(token, 'hex');
  const sockets = new Set();
  const resolveBinary = () => binary ?? resolveAntigravityExecutable({ env, platform });
  const { directory, file } = registryPaths(stateDir);

  const server = https.createServer({
    ...TLS_TRANSPORT,
    handshakeTimeout: 10_000,
    pskCallback: (_socket, identity) => (identity === generation ? pskKey : null),
  });
  server.maxConnections = 32;
  server.headersTimeout = 15_000;
  server.requestTimeout = 55_000;

  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(60_000, () => socket.destroy());
  });

  function validateRequestHeaders(req, res, { isCheckContinue = false } = {}) {
    if (req.method !== 'POST') {
      annotateDiag({ ok: false, http_status: 405, reason: 'request_rejected' });
      sendJson(res, 405, { ok: false, reason: 'request_rejected', message: 'Method not allowed.', deliveryUnknown: false });
      return false;
    }
    if (req.headers['x-bridge-generation'] !== generation) {
      annotateDiag({ ok: false, http_status: 403, reason: 'access_denied' });
      sendJson(res, 403, { ok: false, reason: 'access_denied', message: 'Invalid bridge host generation.', deliveryUnknown: false });
      return false;
    }
    const url = req.url;
    if (!['/health', '/list', '/get', '/send'].includes(url)) {
      annotateDiag({ ok: false, http_status: 404, reason: 'request_rejected' });
      sendJson(res, 404, { ok: false, reason: 'request_rejected', message: 'Unknown Antigravity host endpoint.', deliveryUnknown: false });
      return false;
    }
    const rawContentLength = req.headers['content-length'];
    if (rawContentLength !== undefined) {
      const declaredLength = Number(rawContentLength);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
        annotateDiag({ ok: false, http_status: 413, reason: 'invalid_argument' });
        if (isCheckContinue) {
          sendJson(res, 413, {
            ok: false,
            reason: 'invalid_argument',
            message: 'Antigravity host request exceeded the body size limit.',
            deliveryUnknown: false,
          });
        } else {
          sendOversizedJson(req, res, 'Antigravity host request exceeded the body size limit.');
        }
        return false;
      }
    }
    return true;
  }

  const listState = createAntigravityListState();
  const activeListControllers = new Set();
  let activeSends = 0;
  let activeForegroundLists = 0;
  const sendIdleWaiters = [];
  const bgIdleWaiters = [];
  let warmupController = null;
  let bgController = null;
  let bgTimer = null;
  let bgRunning = false;
  let bgPending = false;
  let bgBatchesInCycle = 0;
  let bgAttemptedIds = new Set();
  let inFlightList = null;
  let closed = false;

  function wakeSendIdleWaiters() {
    if (activeSends > 0) return;
    while (sendIdleWaiters.length > 0) {
      const wake = sendIdleWaiters.shift();
      wake();
    }
    wakeBgIdleWaiters();
  }

  function wakeBgIdleWaiters() {
    if (activeSends > 0 || activeForegroundLists > 0) return;
    while (bgIdleWaiters.length > 0) {
      const wake = bgIdleWaiters.shift();
      wake();
    }
  }

  function waitForQueueIdle(isBusy, waiters, callerSignal) {
    throwIfStopped(callerSignal);
    if (!isBusy()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const onWake = () => {
        if (settled) return;
        settled = true;
        callerSignal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = waiters.indexOf(onWake);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(stopError(callerSignal));
      };
      waiters.push(onWake);
      callerSignal?.addEventListener('abort', onAbort, { once: true });
      if (callerSignal?.aborted) onAbort();
    });
  }

  const waitForSendIdle = callerSignal => waitForQueueIdle(() => activeSends > 0, sendIdleWaiters, callerSignal);
  const waitForBgIdle = callerSignal => waitForQueueIdle(() => activeSends > 0 || activeForegroundLists > 0, bgIdleWaiters, callerSignal);

  function scheduleBackgroundIndex(delayMs = 250, { resetCycle = false } = {}) {
    if (!backgroundIndex || closed) return;
    if (resetCycle && !bgRunning) {
      bgBatchesInCycle = 0;
      bgAttemptedIds = new Set();
    }
    if (bgRunning || bgTimer) return;
    bgPending = true;
    runOutsideDiagContext(() => {
      bgTimer = setTimeout(() => {
        bgTimer = null;
        void runBackgroundIndexBatch();
      }, delayMs);
      bgTimer.unref?.();
    });
  }

  async function runBackgroundIndexBatch() {
    if (!backgroundIndex || closed || bgRunning) return;
    if (!listState.boundConversationsDir || bgBatchesInCycle >= MAX_BG_BATCHES_PER_CYCLE) {
      bgPending = false;
      return;
    }
    if (activeSends > 0 || activeForegroundLists > 0) {
      scheduleBackgroundIndex(500);
      return;
    }
    bgRunning = true;
    const controller = new AbortController();
    bgController = controller;
    activeListControllers.add(controller);
    let moreRemaining = false;
    let pausedForSend = false;
    try {
      bgBatchesInCycle++;
      const outcome = await runOutsideDiagContext(() => backfillAntigravityDiskIndex({
        lsAddress: parsedAddr.address,
        csrfToken,
        listState,
        signal: controller.signal,
        waitForIdle: waitForBgIdle,
        attemptedIds: bgAttemptedIds,
        platform,
      }));
      moreRemaining = !outcome.backedOff && outcome.scanned > 0 && outcome.remaining > 0 && bgBatchesInCycle < MAX_BG_BATCHES_PER_CYCLE;
    } catch {
      pausedForSend = !closed && (controller.signal.aborted || activeSends > 0);
    } finally {
      activeListControllers.delete(controller);
      if (bgController === controller) bgController = null;
      bgRunning = false;
      if (!closed) {
        if (moreRemaining) {
          scheduleBackgroundIndex(200);
        } else if (pausedForSend) {
          bgPending = true;
          if (activeSends === 0) scheduleBackgroundIndex(2_000);
        } else {
          bgPending = false;
        }
      }
    }
  }

  const checkLsHealth = (probeSignal, timeoutMs = 4500) => probeAntigravityLsHealth({
    lsAddress: parsedAddr.address,
    csrfToken,
    signal: probeSignal,
    timeoutMs,
    listState,
  });

  const warmList = () => {
    if (closed || activeSends > 0 || warmupController || inFlightList) return Promise.resolve(null);
    const controller = new AbortController();
    warmupController = controller;
    activeListControllers.add(controller);
    let lastMetrics = null;
    return listAntigravityConversationsDirect({
      lsAddress: parsedAddr.address,
      csrfToken,
      limit: 20,
      signal: controller.signal,
      timeoutMs: 20_000,
      env,
      stateDir: directory,
      listState,
      waitForIdle: waitForSendIdle,
      onMetrics: metrics => { lastMetrics = metrics; },
      platform,
    }).catch(() => null).finally(() => {
      activeListControllers.delete(controller);
      if (warmupController === controller) warmupController = null;
      if (backgroundIndex && !closed && listState.boundConversationsDir && (lastMetrics?.hasMoreUncached || lastMetrics === null)) {
        scheduleBackgroundIndex(250, { resetCycle: true });
      }
    });
  };

  function coalescedList(limit, callerSignal, budgetMs, { allowRetry = true } = {}) {
    throwIfStopped(callerSignal);
    if (closed) throw failure('Antigravity host is closing.', 'route_unavailable');
    const effectiveBudget = budgetMs ?? 15_000;
    const callerDeadline = performance.now() + effectiveBudget;
    // Reuse an in-flight LS list operation when it already covers `limit` and `effectiveBudget` so
    // overlapping panel polls and list_conversations calls do not queue up on the LS or inherit a shorter timeout.
    let entry = inFlightList && inFlightList.limit >= limit && inFlightList.budgetMs >= effectiveBudget
      ? inFlightList
      : null;
    const coalesced = Boolean(entry);
    if (!entry) {
      if (warmupController) {
        try { warmupController.abort(new Error('Aborted warmup for incoming list.')); } catch { /* ignore */ }
        warmupController = null;
      }
      const controller = new AbortController();
      const created = { limit, budgetMs: effectiveBudget, controller, waiters: 0, promise: null };
      activeListControllers.add(controller);
      activeForegroundLists++;
      let lastMetrics = null;
      created.promise = listAntigravityConversationsDirect({
        lsAddress: parsedAddr.address,
        csrfToken,
        limit,
        signal: controller.signal,
        ...(budgetMs !== undefined ? { timeoutMs: budgetMs } : {}),
        env,
        stateDir: directory,
        listState,
        waitForIdle: waitForSendIdle,
        onMetrics: metrics => { lastMetrics = metrics; },
        platform,
      }).finally(() => {
        activeForegroundLists = Math.max(0, activeForegroundLists - 1);
        activeListControllers.delete(controller);
        if (inFlightList === created) inFlightList = null;
        wakeBgIdleWaiters();
        if (backgroundIndex && !closed && listState.boundConversationsDir && lastMetrics?.hasMoreUncached) {
          scheduleBackgroundIndex(250, { resetCycle: true });
        }
      });
      // Prevent unhandledRejection when all waiters abort before upstream settles.
      created.promise.catch(() => {});
      if (!inFlightList || limit > inFlightList.limit || (limit === inFlightList.limit && effectiveBudget > inFlightList.budgetMs)) {
        inFlightList = created;
      }
      entry = created;
    }
    entry.waiters++;
    annotateDiag({ counts: { coalesced, waiters: entry.waiters } });
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        callerSignal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters--;
        if (entry.waiters <= 0) {
          if (inFlightList === entry) inFlightList = null;
          entry.controller.abort(callerSignal.reason ?? new Error('Antigravity host client disconnected.'));
        }
        reject(stopError(callerSignal));
      };
      callerSignal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        result => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.waiters--;
          resolve(result.conversations.length > limit
            ? { ...result, conversations: result.conversations.slice(0, limit) }
            : result);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.waiters--;
          if (coalesced && allowRetry && error?.reason === 'route_unverified' && error?.code !== 'ANTIGRAVITY_NON_LOOPBACK' && !closed && !callerSignal?.aborted) {
            const remaining = Math.floor(callerDeadline - performance.now());
            if (remaining >= 1_000) {
              try {
                coalescedList(limit, callerSignal, remaining, { allowRetry: false }).then(resolve, reject);
              } catch (retryError) {
                reject(retryError);
              }
              return;
            }
          }
          reject(error);
        },
      );
    });
  }

  function handleRequest(req, res, { validated = false } = {}) {
    const incomingTrace = readIncomingTrace(req);
    const url = req.url;
    return runWithDiagContext({
      stateDir: directory,
      env,
      comp: 'ag_host',
      op: 'host_request',
      trace: incomingTrace,
      app: 'antigravity',
      quietSuccess: url === '/health',
    }, () => handleRequestInner(req, res, { validated }));
  }

  async function handleRequestInner(req, res, { validated = false } = {}) {
    if (!validated && !validateRequestHeaders(req, res)) return;
    const url = req.url;

    const reqController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) reqController.abort(new Error('Antigravity host client disconnected.'));
    });

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const status = error.httpStatus ?? 400;
      const reason = hasReason(error.reason) ? error.reason : 'invalid_argument';
      annotateDiag({ ok: false, http_status: status, reason });
      if (status === 413) {
        return sendOversizedJson(req, res, error.message);
      }
      return sendJson(res, status, {
        ok: false,
        reason,
        message: error.message,
        deliveryUnknown: false,
      });
    }

    try {
      if (url === '/health') {
        const binaryAvailable = Boolean(resolveBinary());
        let lsReachable = false;
        let lsReason;
        let lsErrorCode;
        try {
          await checkLsHealth(reqController.signal, 4500);
          lsReachable = true;
        } catch (err) {
          lsReachable = false;
          lsReason = reasonOf(err);
          if (err?.code === 'ANTIGRAVITY_NON_LOOPBACK') lsErrorCode = err.code;
        }
        annotateDiag({ http_status: 200, ok: true });
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: hostRuntimeVersion,
          callerRoles: true,
          binaryAvailable,
          lsReachable,
          ...(lsReason ? { lsReason } : {}),
          ...(lsErrorCode ? { lsErrorCode } : {}),
        });
      }

      if (url === '/list') {
        const limit = body.limit === undefined ? 20 : body.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          annotateDiag({ ok: false, http_status: 400, reason: 'invalid_argument' });
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'limit must be an integer from 1 to 100.', deliveryUnknown: false });
        }
        let budgetMs;
        if (body.budgetMs !== undefined) {
          if (typeof body.budgetMs !== 'number' || !Number.isFinite(body.budgetMs)) {
            annotateDiag({ ok: false, http_status: 400, reason: 'invalid_argument' });
            return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'budgetMs must be a finite number.', deliveryUnknown: false });
          }
          budgetMs = Math.max(1_000, Math.min(50_000, Math.trunc(body.budgetMs)));
        }
        const result = await coalescedList(limit, reqController.signal, budgetMs);
        annotateDiag({
          http_status: 200,
          ok: true,
          counts: {
            returned: result.conversations?.length ?? 0,
            ...(result.warnings?.length ? { warnings: result.warnings.length } : {}),
            ...(result.issues?.length ? { issues: result.issues.length } : {}),
          },
        });
        return sendJson(res, 200, { ok: true, result });
      }

      if (url === '/get') {
        if (typeof body.conversationId !== 'string' || !body.conversationId.trim()) {
          annotateDiag({ ok: false, http_status: 400, reason: 'invalid_argument' });
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'conversationId is required.', deliveryUnknown: false });
        }
        annotateDiag({ target_ref: hashRef('target', body.conversationId) });
        const record = await getAntigravityConversationRecord({
          lsAddress: parsedAddr.address,
          csrfToken,
          conversationId: body.conversationId,
          signal: reqController.signal,
          ...(body.forCaller === true ? { timeoutMs: CALLER_GET_TIMEOUT_MS } : {}),
        });
        if (!record.isSubagent) listState.recordKnownRoot(record.conversation_id);
        const { isSubagent, ...publicRecord } = record;
        annotateDiag({ http_status: 200, ok: true });
        const role = body.forCaller === true || isSubagent ? { isSubagent } : {};
        return sendJson(res, 200, { ok: true, result: { ...publicRecord, archived: false, ...role } });
      }

      if (url === '/send') {
        if (typeof body.conversationId !== 'string' || !body.conversationId.trim() || typeof body.text !== 'string' || !body.text.trim()) {
          annotateDiag({ ok: false, http_status: 400, reason: 'invalid_argument' });
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'conversationId and text are required.', deliveryUnknown: false });
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          annotateDiag({ ok: false, http_status: 400, reason: 'invalid_argument' });
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'title must be a string.', deliveryUnknown: false });
        }
        const targetRef = hashRef('target', body.conversationId);
        annotateDiag({ target_ref: targetRef });
        activeSends++;
        if (warmupController) {
          try { warmupController.abort(new Error('Aborted warmup for incoming send.')); } catch { /* ignore */ }
          warmupController = null;
        }
        if (bgController) {
          bgPending = true;
          try { bgController.abort(new Error('Paused background indexing for incoming send.')); } catch { /* ignore */ }
          bgController = null;
        }
        try {
          // Mandatory pre-write verification: agentapi exits 0 even for non-existent conversations.
          const target = await diagSpan({
            comp: 'ag_host',
            phase: 'host_precheck',
            target_ref: targetRef,
          }, () => getAntigravityConversationRecord({
            lsAddress: parsedAddr.address,
            csrfToken,
            conversationId: body.conversationId,
            signal: reqController.signal,
          }));
          if (target?.isSubagent) {
            throw failure(
              'Cannot message an Antigravity subagent conversation; address its main conversation instead.',
              'target_unavailable',
              { deliveryUnknown: false },
            );
          }
          const sent = await sendAntigravityMessageDirect({
            lsAddress: parsedAddr.address,
            csrfToken,
            conversationId: body.conversationId,
            title: body.title,
            text: body.text,
            binary: resolveBinary(),
            env,
            signal: reqController.signal,
            execFileImpl,
            diagComp: 'ag_host',
            targetStatus: target.status,
            platform,
          });
          if (!target.isSubagent) listState.recordKnownRoot(target.conversation_id);
          annotateDiag({ http_status: 200, ok: true, delivered: true });
          return sendJson(res, 200, { ok: true, result: { ...sent, targetStatus: target.status } });
        } finally {
          activeSends = Math.max(0, activeSends - 1);
          wakeSendIdleWaiters();
          if (backgroundIndex && !closed && bgPending && activeSends === 0) {
            scheduleBackgroundIndex(2_000);
          }
        }
      }
    } catch (error) {
      const taggedError = hasReason(error?.reason);
      const reason = taggedError ? error.reason : 'internal_error';
      const status = statusForReason(reason);
      annotateDiag({
        ok: false,
        reason,
        http_status: status,
        delivered: error?.deliveryUnknown === true ? 'unknown' : false,
      });
      return sendJson(res, status, {
        ok: false,
        reason,
        message: taggedError && error instanceof Error && error.message
          ? error.message
          : 'Antigravity host operation failed.',
        deliveryUnknown: Boolean(error?.deliveryUnknown),
        ...(error?.archived === true ? { archived: true } : {}),
        ...(error?.isSubagent === true || (url === '/get' && body.forCaller === true && error?.archived)
          ? { isSubagent: error.isSubagent === true } : {}),
        ...(error?.notFound === true ? { notFound: true } : {}),
      });
    }
  }

  server.on('checkContinue', (req, res) => {
    if (!validateRequestHeaders(req, res, { isCheckContinue: true })) return;
    if (res.destroyed || res.writableEnded) return;
    res.writeContinue();
    void handleRequest(req, res, { validated: true });
  });

  server.on('request', (req, res) => {
    void handleRequest(req, res);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST_ADDR, () => {
        server.off('error', reject);
        server.on('error', () => {});
        resolve();
      });
    });
    if (unref) server.unref();
    const { port } = server.address();
    const lsKey = computeLsKey(parsedAddr.address, csrfToken);

    ensureStateDirectory(directory);
    checkDirectory(directory);
    await withStateLockAsync(directory, async () => {
      throwIfStopped(signal);
      let stat = null;
      try {
        stat = fs.lstatSync(file);
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) {
        throw failure('Antigravity host registry entry must be a regular file.', 'state_unavailable');
      }
      let prior;
      try {
        prior = await readRawHosts({ stateDir: directory, signal });
      } catch (error) {
        if (error?.code !== 'HOST_JSON_CORRUPT') throw error;
        prior = [];
      }
      const live = prior.filter(host => host.generation !== generation && processAlive(host.pid));
      const maxLivePublishedAt = live.reduce((max, host) => Math.max(max, host.publishedAt), 0);
      const publishedAt = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Date.now(), maxLivePublishedAt + 1));
      const record = validateHostRecord({
        schemaVersion: 1,
        pid: process.pid,
        port,
        generation,
        token,
        publishedAt,
        lsKey,
        callerRoles: true,
      });
      if (dedupLsKey) {
        const duplicate = live.find(host => host.lsKey === record.lsKey && host.callerRoles === true && host.pid !== process.pid);
        if (duplicate) {
          throw failure('An Antigravity bridge host is already registered for this Language Server.', 'state_busy', {
            duplicateLsKey: true,
          });
        }
      }
      const serialized = serializeHosts([record, ...live]);
      replaceTextSync(file, serialized);
      clearAntigravityHostLsExited(directory);
    }, { signal, stateDir: directory });

    let closing;
    const close = ({ reason: closeReason } = {}) => {
      if (closing) return closing;
      closing = (async () => {
        closed = true;
        inFlightList = null;
        bgPending = false;
        if (bgTimer) {
          clearTimeout(bgTimer);
          bgTimer = null;
        }
        if (warmupController) {
          try { warmupController.abort(new Error('Antigravity host closing.')); } catch { /* ignore */ }
          warmupController = null;
        }
        if (bgController) {
          try { bgController.abort(new Error('Antigravity host closing.')); } catch { /* ignore */ }
          bgController = null;
        }
        for (const controller of activeListControllers) controller.abort(new Error('Antigravity host closing.'));
        activeListControllers.clear();
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(() => resolve()));
        try {
          if (!fs.existsSync(directory)) return;
          checkDirectory(directory);
          await withStateLockAsync(directory, async () => {
            if (fs.existsSync(file)) {
              const prior = await readRawHosts({ stateDir: directory });
              const remaining = prior.filter(host => host.generation !== generation && processAlive(host.pid));
              if (remaining.length === 0) {
                unlinkWithSharingRetry(file, 1000);
                if (closeReason === 'ls_unreachable') writeLsExitedMarker(directory);
              } else {
                replaceTextSync(file, serializeHosts(remaining));
              }
            } else if (closeReason === 'ls_unreachable') {
              writeLsExitedMarker(directory);
            }
          }, { stateDir: directory });
        } catch {
          // Best-effort cleanup during shutdown.
        }
      })();
      return closing;
    };

    const isBusy = () => activeSends > 0 || activeForegroundLists > 0;
    return { port, pid: process.pid, generation, close, checkLsHealth, warmList, isBusy };
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => {
      try {
        if (server.listening) server.close(() => resolve());
        else resolve();
      } catch {
        resolve();
      }
    });
    throw error;
  }
}

function requestAntigravityHost(host, endpointPath, body, { signal, deadlineSignal, timeoutMs = 15_000, mutating = false, targetStatus } = {}) {
  const budgetSignal = deadlineSignal ?? signal;
  throwIfStopped(signal);
  if (budgetSignal !== signal) throwIfStopped(budgetSignal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied', { deliveryUnknown: false });
  }
  if (mutating) beforeWrite(budgetSignal);
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
    throw failure('Antigravity host request exceeds maximum size.', 'invalid_argument', { deliveryUnknown: false });
  }
  const useContinue = Buffer.byteLength(payload) > EXPECT_CONTINUE_BYTES;
  const pskKey = Buffer.from(host.token, 'hex');
  const rem = remainingMs(budgetSignal);
  if (rem <= 0) throwIfStopped(budgetSignal);
  const signalBinds = Number.isFinite(rem) && rem <= timeoutMs;
  const waitMs = Math.max(1, Math.min(timeoutMs, rem));
  const trace = currentTraceId();
  const safeEndpoint = SAFE_ENDPOINTS.has(endpointPath) ? endpointPath : '/request';
  const statusNote = safeTargetStatusSuffix(targetStatus);
  const startedAt = performance.now();

  return diagSpan({
    comp: 'antigravity',
    phase: 'host_request',
    transport: 'host',
    host_pid: host.pid,
    budget_ms: Math.round(waitMs),
  }, span => new Promise((resolve, reject) => {
    let settled = false;
    let wrote = false;
    let responseReceived = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (budgetSignal && budgetSignal !== signal) budgetSignal.removeEventListener('abort', onDeadlineAbort);
      span.annotate({ wrote });
      if (error) {
        req.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };

    const req = https.request({
      ...TLS_TRANSPORT,
      agent: false,
      host: HOST_ADDR,
      port: host.port,
      method: 'POST',
      path: endpointPath,
      pskCallback: () => ({ identity: host.generation, psk: pskKey }),
      // PSK authenticates both peers directly without X.509 certificates.
      checkServerIdentity: () => undefined,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'X-Bridge-Generation': host.generation,
        ...(trace ? { 'X-Bridge-Trace-Id': trace } : {}),
        ...(useContinue ? { Expect: '100-continue' } : {}),
      },
    }, res => {
      responseReceived = true;
      const statusCode = res.statusCode ?? 0;
      span.annotate({ http_status: statusCode });
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          span.annotate({ detail: 'host_invalid_json' });
          finish(failure(
            `Antigravity host response for ${safeEndpoint} exceeded the size limit (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)})${statusNote}.`,
            wrote ? 'delivery_unconfirmed' : 'protocol_incompatible',
            { deliveryUnknown: wrote },
          ));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', err => {
        const errCode = safeErrCode(err);
        const meta = [errCode, statusCode ? `HTTP ${statusCode}` : '', formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
        span.annotate({
          ...(errCode ? { err_code: errCode } : {}),
          detail: wrote ? 'host_dropped_after_write' : 'host_connect_error',
        });
        finish(
          wrote
            ? failure(`Antigravity host connection dropped after sending to ${safeEndpoint} (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure(`Antigravity host connection failed for ${safeEndpoint} (${meta}).`, 'route_unavailable', { unreachableHost: true }),
        );
      });
      res.on('close', () => {
        if (settled || res.complete) return;
        const meta = [statusCode ? `HTTP ${statusCode}` : '', formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
        span.annotate({
          detail: wrote ? 'host_dropped_after_write' : 'host_connect_error',
        });
        finish(
          wrote
            ? failure(`Antigravity host connection dropped after sending to ${safeEndpoint} (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure(`Antigravity host connection failed for ${safeEndpoint} (${meta}).`, 'route_unavailable', { unreachableHost: true }),
        );
      });
      res.on('end', () => {
        if (settled) return;
        const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
        let parsed;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
          parsed = JSON.parse(text);
        } catch {
          if (!wrote && statusCode === 408) {
            span.annotate({ detail: 'host_http_timeout' });
            return finish(failure(
              `Antigravity host timed out before completing ${safeEndpoint} (HTTP 408, ${elapsedText}).`,
              'route_unverified',
              { deliveryUnknown: false },
            ));
          }
          span.annotate({ detail: 'host_invalid_json' });
          return finish(
            wrote
              ? failure(`Antigravity host returned an unreadable confirmation for ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure(`Antigravity host returned invalid JSON for ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText}).`, 'protocol_incompatible'),
          );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          if (!wrote && statusCode === 408) {
            span.annotate({ detail: 'host_http_timeout' });
            return finish(failure(
              `Antigravity host timed out before completing ${safeEndpoint} (HTTP 408, ${elapsedText}).`,
              'route_unverified',
              { deliveryUnknown: false },
            ));
          }
          span.annotate({ detail: 'host_invalid_json' });
          return finish(
            wrote
              ? failure(`Antigravity host returned an unexpected confirmation shape for ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure(`Antigravity host returned an unexpected response shape for ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText}).`, 'protocol_incompatible'),
          );
        }
        if (mutating && !wrote && parsed.ok === true) {
          span.annotate({ detail: 'host_invalid_json' });
          return finish(failure('Antigravity host confirmed a send before receiving the request body.',
            'protocol_incompatible', { deliveryUnknown: false }));
        }
        if (wrote) {
          const submitted = statusCode >= 200 && statusCode < 300 && parsed.ok === true &&
            parsed.result?.status === 'submitted' && parsed.result.recipientId === body.conversationId;
          const rejected = parsed.ok === false && hasReason(parsed.reason) &&
            (parsed.deliveryUnknown === true || (parsed.deliveryUnknown === false && REASONS[parsed.reason].delivered === false));
          if (!submitted && !rejected) {
            span.annotate({ detail: 'host_invalid_json' });
            return finish(failure(
              `Antigravity host did not confirm the intended recipient for ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText})${statusNote}; delivery is unconfirmed.`,
              'delivery_unconfirmed', { deliveryUnknown: true },
            ));
          }
        }
        if (parsed.ok !== true) {
          const reason = hasReason(parsed.reason) ? parsed.reason : (wrote ? 'delivery_unconfirmed' : (statusCode === 408 ? 'route_unverified' : 'internal_error'));
          const deliveryUnknown = Boolean(parsed.deliveryUnknown);
          return finish(failure(
            typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message
              : `Antigravity host rejected ${safeEndpoint} (HTTP ${statusCode}, ${elapsedText})${statusNote}.`,
            reason,
            {
              deliveryUnknown,
              ...(parsed.archived === true ? { archived: true } : {}),
              ...(typeof parsed.isSubagent === 'boolean' ? { isSubagent: parsed.isSubagent } : {}),
              ...(parsed.notFound === true ? { notFound: true } : {}),
            },
          ));
        }
        finish(null, parsed);
      });
    });

    const abortFrom = source => {
      const deadline = source?.reason?.code === 'BRIDGE_DEADLINE';
      if (deadline) span.annotate({ detail: 'host_http_timeout' });
      if (wrote) {
        const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
        finish(
          deadline
            ? failure(`The Antigravity send (${safeEndpoint}) reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
            : failure(`The Antigravity send (${safeEndpoint}) was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
        );
      } else {
        finish(stopError(source));
      }
    };
    const onAbort = () => abortFrom(signal);
    const onDeadlineAbort = () => abortFrom(budgetSignal);

    const timer = signalBinds ? null : setTimeout(() => {
      span.annotate({ detail: 'host_http_timeout' });
      const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
      if (signal?.aborted || budgetSignal?.aborted || remainingMs(budgetSignal) <= 0) {
        if (wrote) {
          const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE'
            || budgetSignal?.reason?.code === 'BRIDGE_DEADLINE'
            || remainingMs(budgetSignal) <= 0;
          finish(
            deadline
              ? failure(`The Antigravity send (${safeEndpoint}) reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
              : failure(`The Antigravity send (${safeEndpoint}) was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
          );
        } else {
          const stopSource = budgetSignal?.aborted || remainingMs(budgetSignal) <= 0 ? budgetSignal : signal;
          let stopped;
          try { throwIfStopped(stopSource); } catch (err) { stopped = err; }
          finish(stopped ?? stopError(stopSource));
        }
        return;
      }
      if (wrote) {
        finish(failure(`Antigravity host did not confirm ${safeEndpoint} within ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
      } else {
        finish(failure(`Antigravity host did not answer ${safeEndpoint} within ${elapsedText}.`, 'route_unverified'));
      }
    }, Math.max(1, Math.ceil(timeoutMs)));
    timer?.unref?.();

    req.on('error', error => {
      if (settled) return;
      if (responseReceived && (error?.code === 'EPIPE' || error?.code === 'ECONNRESET')) return;
      if (signal?.aborted) return onAbort();
      if (budgetSignal?.aborted) return onDeadlineAbort();
      const errCode = safeErrCode(error);
      const meta = [errCode, formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
      if (wrote) {
        span.annotate({ ...(errCode ? { err_code: errCode } : {}), detail: 'host_dropped_after_write' });
        return finish(failure(`Antigravity host disconnected after sending to ${safeEndpoint} (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
      }
      span.annotate({
        ...(errCode ? { err_code: errCode } : {}),
        detail: isTlsError(error) ? 'host_tls_error' : 'host_connect_error',
      });
      finish(failure(`Antigravity host is not reachable for ${safeEndpoint} (${meta}).`, 'route_unavailable', { unreachableHost: true }));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (budgetSignal && budgetSignal !== signal) budgetSignal.addEventListener('abort', onDeadlineAbort, { once: true });
    if (signal?.aborted) return onAbort();
    if (budgetSignal?.aborted) return onDeadlineAbort();

    const writePayload = () => {
      if (settled || responseReceived) return;
      if (mutating) {
        try {
          beforeWrite(budgetSignal);
        } catch (error) {
          return finish(error);
        }
        wrote = true;
      }
      req.end(payload);
    };

    if (useContinue) {
      req.once('continue', writePayload);
      req.flushHeaders();
    } else if (mutating) {
      // Wait for TLS-PSK authentication before transmitting a mutating body so connection or
      // handshake failures stay provably pre-write (deliveryUnknown: false).
      req.on('socket', socket => {
        socket.once('secureConnect', writePayload);
      });
    } else {
      req.end(payload);
    }
  }));
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function readDirectEnv(env, platform = process.platform) {
  return {
    lsAddress: readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform),
    csrfToken: readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform),
  };
}

function hasDirectEnv(env, platform = process.platform) {
  const { lsAddress, csrfToken } = readDirectEnv(env, platform);
  return Boolean(lsAddress && csrfToken);
}

const directListStates = new Map();
const MAX_DIRECT_LIST_STATES = 8;

function getDirectListState(lsAddress, csrfToken) {
  let key;
  try {
    key = computeLsKey(lsAddress, csrfToken);
  } catch {
    return undefined;
  }
  let state = directListStates.get(key);
  if (!state) {
    state = createAntigravityListState();
    directListStates.set(key, state);
    while (directListStates.size > MAX_DIRECT_LIST_STATES) {
      const oldest = directListStates.keys().next().value;
      directListStates.delete(oldest);
    }
  }
  return state;
}

function listBudgetFromSignal(signal) {
  const rem = remainingMs(signal);
  if (!Number.isFinite(rem)) return undefined;
  return Math.max(1_000, Math.min(Math.floor(rem - 1_000), 14_000));
}

async function listFromHostGroups(groups, { limit, signal, direct }) {
  const budgetMs = listBudgetFromSignal(signal);
  const body = budgetMs !== undefined ? { limit, budgetMs } : { limit };
  const rem = remainingMs(signal);
  const boundedByOuter = Number.isFinite(rem) && rem <= LIST_GROUP_MIN_REM_MS;
  const groupTimeoutMs = Number.isFinite(rem) && rem > LIST_GROUP_MIN_REM_MS
    ? Math.min(LIST_HOST_TIMEOUT_MS, Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(rem - LIST_GROUP_HEADROOM_MS)))
    : LIST_HOST_TIMEOUT_MS;
  const groupDeadline = performance.now() + groupTimeoutMs;

  const hosts = groups.map(async group => {
    let groupError;
    const sliceBudget = !boundedByOuter && (Boolean(direct) || groups.length > 1 || group.length > 1);
    for (let i = 0; i < group.length; i++) {
      const host = group[i];
      let hostTimeoutMs = LIST_HOST_TIMEOUT_MS;
      if (sliceBudget) {
        const leftInGroup = Math.floor(groupDeadline - performance.now());
        if (leftInGroup <= 0) {
          groupError = pickPriorityError(groupError, failure('Antigravity host did not answer /list in time.', 'route_unverified'));
          break;
        }
        const remainingHosts = group.length - i;
        hostTimeoutMs = remainingHosts > 1
          ? Math.min(leftInGroup, Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(leftInGroup / remainingHosts)))
          : leftInGroup;
      }
      const hostBody = sliceBudget && (budgetMs !== undefined || group.length > 1)
        ? { limit, budgetMs: Math.max(1_000, Math.min(budgetMs ?? (LIST_HOST_TIMEOUT_MS - 1_000), Math.floor(hostTimeoutMs - 500))) }
        : body;
      try {
        const response = await requestAntigravityHost(host, '/list', hostBody, { signal, timeoutMs: hostTimeoutMs });
        return { ok: true, result: response.result ?? { conversations: [], warnings: [] } };
      } catch (error) {
        if (signal?.aborted) return { ok: false, aborted: true, error };
        groupError = pickPriorityError(groupError, error);
      }
    }
    return { ok: false, error: groupError };
  });

  // Probe all surfaces within the same call budget. Merge in priority order, independent of timing.
  const [local, ...outcomes] = await Promise.all([
    direct?.then(result => ({ ok: true, result }), error => ({ ok: false, error })),
    ...hosts,
  ]);
  throwIfStopped(signal);

  const merged = new Map();
  const warnings = [];
  const issues = [];
  if (local?.ok) {
    outcomes.unshift(local);
  } else if (local) {
    const localFallbackAllowed =
      local.error?.reason === 'route_unavailable' ||
      local.error?.reason === 'access_denied' ||
      (local.error?.reason === 'route_unverified' && local.error?.code !== 'ANTIGRAVITY_NON_LOOPBACK');
    if (!localFallbackAllowed) throw local.error;
    annotateDiag({ transport: 'host' });
    pushIssue(issues, local.error.reason);
    warnings.push('Direct Antigravity Language Server environment was unreachable; used registered Antigravity host instead.');
  }
  let succeeded = 0;
  let lastError;
  for (const entry of outcomes) {
    if (entry.ok) {
      succeeded++;
      for (const conv of entry.result.conversations ?? []) mergeConversation(merged, conv);
      for (const warning of entry.result.warnings ?? []) {
        if (!warnings.includes(warning)) warnings.push(warning);
      }
      for (const issue of entry.result.issues ?? []) {
        if (issue?.reason) pushIssue(issues, issue.reason);
      }
    } else if (entry.error) {
      lastError = pickPriorityError(lastError, entry.error);
      pushIssue(issues, entry.error.reason);
    }
  }
  if (succeeded === 0) {
    throw pickPriorityError(local?.error, lastError) ?? failure('No registered Antigravity host answered the listing request.', 'route_unavailable');
  }
  if (lastError) {
    warnings.push('Some registered Antigravity hosts did not answer; the conversation list may be incomplete.');
  }
  return { conversations: sortMergedConversations(merged, limit), warnings, ...(issues.length ? { issues } : {}) };
}

async function otherSurfaceHostGroups({ stateDir, lsAddress, csrfToken, signal }) {
  if (!stateDir) return [];
  let directLsKey;
  try { directLsKey = computeLsKey(lsAddress, csrfToken); } catch { return []; }
  const hosts = await getAntigravityHosts({ stateDir, signal }).catch(error => {
    throwIfStopped(signal);
    return [];
  });
  return groupHostsByLsKey(hosts.filter(host => host.lsKey !== directLsKey));
}

export async function listAntigravityConversations({ stateDir, env = process.env, limit = 20, signal, antigravity, platform = process.platform } = {}) {
  throwIfStopped(signal);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
  if (antigravity?.list) {
    return antigravity.list({ limit, signal });
  }
  if (hasDirectEnv(env, platform)) {
    const { lsAddress, csrfToken } = readDirectEnv(env, platform);
    annotateDiag({ transport: 'direct' });
    const otherGroups = await otherSurfaceHostGroups({
      stateDir,
      lsAddress,
      csrfToken,
      signal,
    });
    if (otherGroups.length > 0) {
      annotateDiag({
        counts: {
          hosts: otherGroups.reduce((sum, group) => sum + group.length, 0),
          groups: otherGroups.length,
        },
      });
    }
    const baseDirectTimeoutMs = listBudgetFromSignal(signal);
    const directRem = remainingMs(signal);
    const directTimeoutMs = otherGroups.length > 0 && Number.isFinite(directRem) && directRem > LIST_GROUP_MIN_REM_MS
      ? Math.min(baseDirectTimeoutMs, Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(directRem - LIST_GROUP_HEADROOM_MS)))
      : baseDirectTimeoutMs;
    const direct = listAntigravityConversationsDirect({
      lsAddress,
      csrfToken,
      limit,
      signal,
      timeoutMs: directTimeoutMs,
      env,
      stateDir,
      listState: getDirectListState(lsAddress, csrfToken),
      platform,
    });
    return otherGroups.length ? listFromHostGroups(otherGroups, { limit, signal, direct }) : direct;
  }
  annotateDiag({ transport: 'host' });
  const { live: hosts, dead } = await inspectAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failure(formatNoLiveHostMessage(dead.length), 'route_unavailable');
  }
  return listFromHostGroups(groups, { limit, signal });
}

async function getFromHostGroups(groups, conversationId, signal, forCaller = false, { hasDirect = false } = {}) {
  const body = forCaller ? { conversationId, forCaller } : { conversationId };
  const baseTimeoutMs = forCaller ? CALLER_GET_TIMEOUT_MS : LIST_HOST_TIMEOUT_MS;
  const rem = remainingMs(signal);
  const boundedByOuter = Number.isFinite(rem) && rem <= LIST_GROUP_MIN_REM_MS;
  const groupTimeoutMs = Number.isFinite(rem) && rem > LIST_GROUP_MIN_REM_MS
    ? Math.min(baseTimeoutMs, Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(rem - LIST_GROUP_HEADROOM_MS)))
    : baseTimeoutMs;
  const groupDeadline = performance.now() + groupTimeoutMs;

  const outcomes = await Promise.all(groups.map(async group => {
    let lastError;
    let unknownRole = false;
    const sliceBudget = !boundedByOuter && (hasDirect || groups.length > 1 || group.length > 1);
    for (let i = 0; i < group.length; i++) {
      const host = group[i];
      let hostTimeoutMs = baseTimeoutMs;
      if (sliceBudget) {
        const leftInGroup = Math.floor(groupDeadline - performance.now());
        if (leftInGroup <= 0) {
          lastError = pickPriorityError(lastError, failure('Antigravity host did not answer /get in time.', 'route_unverified'));
          break;
        }
        const remainingHosts = group.length - i;
        hostTimeoutMs = remainingHosts > 1
          ? Math.min(leftInGroup, Math.max(LIST_GROUP_HEADROOM_MS, Math.floor(leftInGroup / remainingHosts)))
          : leftInGroup;
      }
      try {
        const { result } = await requestAntigravityHost(
          host,
          '/get',
          body,
          { signal, timeoutMs: hostTimeoutMs },
        );
        // Legacy sidecars omit isSubagent even for children. An explicit answer
        // from another sidecar on this same LS can resolve the uncertainty.
        if (forCaller && (result?.conversation_id !== conversationId || typeof result.isSubagent !== 'boolean')) {
          unknownRole = true;
          continue;
        }
        return { host, result };
      } catch (error) {
        throwIfStopped(signal);
        if (error.reason === 'target_unavailable') {
          if (forCaller && error.archived && typeof error.isSubagent !== 'boolean') {
            unknownRole = true;
            continue;
          }
          if (error.archived) return { archivedError: error };
          return { targetMissingError: error, unknownRole };
        }
        lastError = pickPriorityError(lastError, error);
      }
    }
    return { lastError, unknownRole };
  }));
  throwIfStopped(signal);
  let selected;
  let archivedError;
  let targetMissingError;
  let lastError;
  for (const entry of outcomes) {
    if (forCaller && entry.result?.isSubagent) return entry;
    if (forCaller && entry.archivedError?.isSubagent) throw entry.archivedError;
    if (entry.result && preferConversation(entry.result, selected?.result)) selected = entry;
    archivedError ??= entry.archivedError;
    targetMissingError ??= entry.targetMissingError;
    if (entry.lastError) lastError = pickPriorityError(lastError, entry.lastError);
  }
  if (outcomes.some(entry => entry.unknownRole)) {
    throw failure('An Antigravity host could not verify the caller role. Restart the Antigravity bridge host.',
      'caller_unverified', { application: 'antigravity' });
  }
  return selected ?? { host: null, result: null, archivedError, targetMissingError, lastError };
}

async function resolveWithDirectLs({ stateDir, env, conversationId, signal, forCaller = false,
  preferredDirect = false, preferredHost, failedPreferredError, platform = process.platform }) {
  annotateDiag({ transport: 'direct' });
  const { lsAddress, csrfToken } = readDirectEnv(env, platform);
  let direct;
  let directError;
  try {
    direct = await getAntigravityConversationDirect({
      lsAddress,
      csrfToken,
      conversationId,
      signal,
      ...(forCaller ? { timeoutMs: CALLER_GET_TIMEOUT_MS } : {}),
    });
    if (forCaller || preferredDirect) return { target: direct, host: null };
  } catch (error) {
    throwIfStopped(signal);
    const fallbackAllowed = ['target_unavailable', 'route_unavailable', 'access_denied'].includes(error.reason) ||
      (error.reason === 'route_unverified' && error.code !== 'ANTIGRAVITY_NON_LOOPBACK');
    if (!fallbackAllowed) throw error;
    if (forCaller && (error.archived || error.isSubagent)) throw error;
    directError = error;
  }

  let groups = await otherSurfaceHostGroups({ stateDir, lsAddress, csrfToken, signal });
  if (failedPreferredError) {
    groups = groups.map(group => group.filter(host => host.generation !== preferredHost.generation))
      .filter(group => group.length > 0);
  }
  if (!groups.length) {
    if (direct) return { target: direct, host: null };
    throw failedPreferredError ?? directError;
  }
  annotateDiag({ counts: { hosts: groups.reduce((sum, group) => sum + group.length, 0), groups: groups.length } });
  const found = await getFromHostGroups(groups, conversationId, signal, forCaller, { hasDirect: Boolean(direct) });
  // Listing puts direct first on ties. Use the same winner for precheck and standalone sends.
  if (direct && (!found.result || !preferConversation(found.result, direct))) return { target: direct, host: null };
  annotateDiag({ transport: 'host' });
  if (found.result) return { target: found.result, host: found.host };
  if (found.archivedError) throw found.archivedError;
  if (forCaller && directError.reason !== 'route_unavailable') throw directError;
  if (directError.reason === 'route_unverified') {
    throw failedPreferredError ?? pickPriorityError(directError, found.lastError);
  }
  if (directError.reason !== 'target_unavailable' && found.targetMissingError) found.targetMissingError.viaSharedHost = true;
  const transportError = directError.reason === 'target_unavailable'
    ? found.lastError
    : (found.lastError ? pickPriorityError(directError, found.lastError) : undefined);
  throw transportError ?? failedPreferredError ?? found.targetMissingError ?? directError;
}

export async function resolveAntigravityTarget({ stateDir, env = process.env, conversationId, signal, antigravity, forCaller = false, platform = process.platform } = {}) {
  throwIfStopped(signal);
  const targetRef = hashRef('target', conversationId);
  if (targetRef) annotateDiag({ target_ref: targetRef });
  if (antigravity?.get) {
    const target = await antigravity.get({ conversationId, signal });
    return { target, host: null };
  }
  if (hasDirectEnv(env, platform)) {
    return resolveWithDirectLs({ stateDir, env, conversationId, signal, forCaller, platform });
  }
  annotateDiag({ transport: 'host' });
  const { live: hosts, dead } = await inspectAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failure(formatNoLiveHostMessage(dead.length), 'route_unavailable');
  }
  const found = await getFromHostGroups(groups, conversationId, signal, forCaller);
  if (found.result) return { target: found.result, host: found.host };
  if (found.archivedError) throw found.archivedError;
  if (found.targetMissingError) found.targetMissingError.viaSharedHost = true;
  throw found.lastError ?? found.targetMissingError ?? failure('No registered Antigravity host answered the lookup request.', 'route_unavailable');
}

export async function getAntigravityConversation(options = {}) {
  const { target } = await resolveAntigravityTarget(options);
  return target;
}

export async function sendToAntigravity({
  stateDir,
  env = process.env,
  conversationId,
  title = 'Bridge message',
  text,
  signal,
  antigravity,
  binary,
  execFileImpl,
  preferredHost,
  preferredDirect = false,
  targetStatus,
  platform = process.platform,
} = {}) {
  throwIfStopped(signal);
  const targetRef = hashRef('target', conversationId);
  if (targetRef) annotateDiag({ target_ref: targetRef });
  if (antigravity?.send) {
    return antigravity.send({ conversationId, title, text, signal });
  }
  let failedPreferredError = null;
  if (preferredHost) {
    annotateDiag({ transport: 'host' });
    try {
      const response = await requestAntigravityHost(
        preferredHost,
        '/send',
        { conversationId, title, text },
        { signal, timeoutMs: 48_000, mutating: true, targetStatus },
      );
      return response.result;
    } catch (error) {
      if (!(error?.unreachableHost === true && error?.deliveryUnknown !== true)) {
        throw error;
      }
      throwIfStopped(signal);
      failedPreferredError = error;
    }
  }
  if (hasDirectEnv(env, platform)) {
    const { lsAddress, csrfToken } = readDirectEnv(env, platform);
    // Recheck the selected surface immediately before writing, without rescanning
    // other surfaces when the caller already completed the multi-LS precheck.
    const { target, host } = await resolveWithDirectLs({
      stateDir, env, conversationId, signal, preferredDirect, preferredHost, failedPreferredError, platform,
    });
    if (target?.isSubagent) {
      throw failure(
        'Cannot message an Antigravity subagent conversation; address its main conversation instead.',
        'target_unavailable',
        { deliveryUnknown: false },
      );
    }
    if (host) {
      const response = await requestAntigravityHost(
        host,
        '/send',
        { conversationId, title, text },
        { signal, timeoutMs: 48_000, mutating: true, targetStatus: target.status ?? targetStatus },
      );
      return response.result;
    }
    const sent = await sendAntigravityMessageDirect({
      lsAddress,
      csrfToken,
      conversationId,
      title,
      text,
      binary,
      env,
      signal,
      execFileImpl,
      targetStatus: target.status,
      platform,
    });
    return { ...sent, targetStatus: target.status };
  }
  annotateDiag({ transport: 'host' });
  const { live: hosts, dead } = await inspectAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failedPreferredError ?? failure(formatNoLiveHostMessage(dead.length), 'route_unavailable');
  }
  const candidates = failedPreferredError
    ? hosts.filter(host => host.generation !== preferredHost.generation)
    : hosts;
  if (candidates.length === 0) {
    throw failedPreferredError;
  }
  let chosen = candidates[0];
  let resolvedTargetStatus = targetStatus;
  if (candidates.length > 1 || failedPreferredError) {
    const found = await getFromHostGroups(groupHostsByLsKey(candidates), conversationId, signal);
    if (!found.host) {
      throw found.archivedError ?? found.lastError ?? failedPreferredError ?? found.targetMissingError ?? failure('No registered Antigravity host could verify the selected conversation.', 'route_unavailable');
    }
    if (found.result?.isSubagent) {
      throw failure(
        'Cannot message an Antigravity subagent conversation; address its main conversation instead.',
        'target_unavailable',
        { deliveryUnknown: false },
      );
    }
    chosen = found.host;
    resolvedTargetStatus = found.result?.status ?? resolvedTargetStatus;
  }
  const response = await requestAntigravityHost(
    chosen,
    '/send',
    { conversationId, title, text },
    { signal, timeoutMs: 48_000, mutating: true, targetStatus: resolvedTargetStatus },
  );
  return response.result;
}

function probeErrorDetail(error, fallback) {
  if (error?.reason === 'access_denied' && (hasUnsafeNodeDebug() || /NODE_DEBUG/i.test(error?.message ?? ''))) {
    return 'Antigravity requests are blocked while unsafe NODE_DEBUG or NODE_DEBUG_NATIVE tracing is active.';
  }
  return error?.message ?? fallback;
}

export async function probeAntigravityHost({ stateDir, env = process.env, signal, antigravity, binary, platform = process.platform } = {}) {
  throwIfStopped(signal);
  if (antigravity?.probe) {
    return antigravity.probe({ signal });
  }
  if (hasDirectEnv(env, platform)) {
    const { lsAddress, csrfToken } = readDirectEnv(env, platform);
    const binaryAvailable = Boolean(binary ?? resolveAntigravityExecutable({ env, platform }));
    const directState = getDirectListState(lsAddress, csrfToken);
    try {
      await probeAntigravityLsHealth({
        lsAddress,
        csrfToken,
        signal,
        timeoutMs: 6000,
        listState: directState,
      });
      return {
        configured: true,
        reachable: true,
        mode: 'direct',
        binaryAvailable,
        detail: binaryAvailable
          ? 'Antigravity Language Server and CLI executable are available.'
          : 'Antigravity Language Server is reachable, but the agy/agentapi executable was not found.',
        reason: binaryAvailable ? undefined : 'route_unavailable',
      };
    } catch (error) {
      throwIfStopped(signal);
      const allowFallback =
        error.reason === 'route_unavailable' ||
        error.reason === 'access_denied' ||
        (error.reason === 'route_unverified' && error.code !== 'ANTIGRAVITY_NON_LOOPBACK');
      const remBeforeFallback = remainingMs(signal);
      const preFallbackTimeoutMs = Number.isFinite(remBeforeFallback)
        ? Math.min(6500, Math.floor(remBeforeFallback - 500))
        : 6500;
      if (allowFallback && preFallbackTimeoutMs >= 250) {
        const otherGroups = await otherSurfaceHostGroups({
          stateDir,
          lsAddress,
          csrfToken,
          signal,
        });
        const otherHosts = otherGroups.flat();
        const remForProbe = remainingMs(signal);
        const fallbackTimeoutMs = Number.isFinite(remForProbe)
          ? Math.min(6500, Math.floor(remForProbe - 500))
          : 6500;
        if (otherHosts.length > 0 && fallbackTimeoutMs >= 250) {
          const { matched } = await probeHostsConcurrently(otherHosts, {
            signal,
            timeoutMs: fallbackTimeoutMs,
            isMatch: health => Boolean(health?.lsReachable),
          });
          if (matched) {
            const { health } = matched;
            return {
              configured: true,
              reachable: true,
              mode: 'host',
              hostVersion: validVersion(health.version),
              binaryAvailable: Boolean(health.binaryAvailable),
              detail: health.binaryAvailable
                ? 'A registered Antigravity host is reachable and its CLI executable is available.'
                : 'A registered Antigravity host reached the Language Server, but the agy/agentapi executable was not found.',
              reason: health.binaryAvailable ? undefined : 'route_unavailable',
            };
          }
        }
      }
      const directReason = error.reason ?? 'route_unavailable';
      return {
        configured: true,
        reachable: false,
        mode: 'direct',
        hostState: error?.code === 'ANTIGRAVITY_NON_LOOPBACK'
          ? 'non_loopback'
          : directReason === 'invalid_argument'
            ? 'invalid_config'
            : directReason === 'route_unverified'
              ? 'timeout'
              : directReason === 'protocol_incompatible'
                ? 'protocol_incompatible'
                : directReason === 'access_denied'
                  ? 'access_denied'
                  : 'direct_unreachable',
        binaryAvailable,
        detail: probeErrorDetail(error, 'Antigravity Language Server is not reachable.'),
        reason: directReason,
      };
    }
  }

  let registry;
  try {
    registry = await inspectAntigravityHosts({ stateDir, signal });
  } catch (error) {
    throwIfStopped(signal);
    if (error?.reason === 'state_busy') {
      return {
        configured: true,
        reachable: false,
        mode: 'host',
        hostState: 'state_busy',
        binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env, platform })),
        detail: 'The Antigravity host registry was temporarily busy.',
        reason: 'state_busy',
      };
    }
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      hostState: 'state_unavailable',
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env, platform })),
      detail: 'Saved Antigravity host records are malformed or unreadable.',
      reason: error.reason ?? 'state_unavailable',
    };
  }

  const hosts = registry.live;
  if (hosts.length === 0) {
    const deadCount = registry.dead.length;
    const noun = deadCount === 1 ? 'registration' : 'registrations';
    return {
      configured: false,
      reachable: false,
      mode: 'none',
      hostState: deadCount > 0 ? 'exited' : 'absent',
      deadHostCount: deadCount,
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env, platform })),
      detail: deadCount > 0
        ? `No live Antigravity host is registered in this bridge’s state directory (${deadCount} exited/stale host ${noun} found in state).`
        : 'No live Antigravity host is registered in this bridge’s state directory (no host registration file found).',
      reason: 'route_unavailable',
    };
  }

  const { matched, fallbackHealth, lastError } = await probeHostsConcurrently(hosts, {
    signal,
    timeoutMs: 6500,
    isMatch: health => Boolean(health?.lsReachable),
  });
  if (matched) {
    const { health } = matched;
    return {
      configured: true,
      reachable: true,
      mode: 'host',
      hostVersion: validVersion(health.version),
      binaryAvailable: Boolean(health.binaryAvailable),
      detail: health.binaryAvailable
        ? 'A registered Antigravity host is reachable and its CLI executable is available.'
        : 'A registered Antigravity host reached the Language Server, but the agy/agentapi executable was not found.',
      reason: health.binaryAvailable ? undefined : 'route_unavailable',
    };
  }

  if (fallbackHealth) {
    if (fallbackHealth.lsErrorCode === 'ANTIGRAVITY_NON_LOOPBACK') {
      return {
        configured: true,
        reachable: false,
        mode: 'host',
        hostState: 'non_loopback',
        hostAlive: true,
        binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
        detail: 'A registered Antigravity host is alive, but its Language Server localhost address resolved to a non-loopback address.',
        reason: 'route_unverified',
      };
    }
    if (fallbackHealth.lsReason === 'route_unverified') {
      return {
        configured: true,
        reachable: false,
        mode: 'host',
        hostState: 'timeout',
        hostAlive: true,
        binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
        detail: 'A registered Antigravity host is alive, but its Language Server did not answer the health probe in time.',
        reason: 'route_unverified',
      };
    }
    if (fallbackHealth.lsReason === 'access_denied') {
      return {
        configured: true,
        reachable: false,
        mode: 'host',
        hostState: 'access_denied',
        hostAlive: true,
        binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
        detail: 'A registered Antigravity host is alive, but its Language Server denied access.',
        reason: 'access_denied',
      };
    }
    if (fallbackHealth.lsReason === 'protocol_incompatible') {
      return {
        configured: true,
        reachable: false,
        mode: 'host',
        hostState: 'protocol_incompatible',
        hostAlive: true,
        binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
        detail: 'A registered Antigravity host is alive, but its Language Server returned an incompatible response.',
        reason: 'protocol_incompatible',
      };
    }
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      hostState: 'ls_unreachable',
      hostAlive: true,
      binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
      detail: 'A registered Antigravity host is alive, but its Language Server is not reachable.',
      reason: 'route_unavailable',
    };
  }
  const finalReason = lastError?.reason ?? 'route_unavailable';
  return {
    configured: true,
    reachable: false,
    mode: 'host',
    hostState: lastError?.code === 'ANTIGRAVITY_NON_LOOPBACK'
      ? 'non_loopback'
      : finalReason === 'route_unverified'
        ? 'timeout'
        : finalReason === 'protocol_incompatible'
          ? 'protocol_incompatible'
          : finalReason === 'access_denied'
            ? 'access_denied'
            : 'unreachable',
    binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env, platform })),
    detail: probeErrorDetail(lastError, 'Registered Antigravity host endpoints did not answer.'),
    reason: finalReason,
  };
}
