// Direct Connect HTTP+JSON client and agentapi CLI sender for Antigravity.
// CSRF tokens are only sent to validated loopback addresses and never written to disk.
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeWrite, isCancelledError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { isLocalAbsolutePath, scrubChildEnv, WIN32_DRIVE_ABS } from '../../child-env.mjs';
import { annotateDiag, classifyStderr, diagSpan, hashRef } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import { readBoundedJson } from '../../state-files.mjs';
import { ownerId } from '../../store.mjs';
import { resolveAntigravityExecutable, validateAntigravityMessageArgs } from './binary.mjs';

export const ANTIGRAVITY_PARTIAL_LIST_WARNING = 'Antigravity conversation listing reached its time limit; showing the newest conversations found so far.';
export const ANTIGRAVITY_STALE_LIST_WARNING = 'Antigravity did not respond in time; showing recently cached Antigravity conversations.';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const SEND_RPC_TIMEOUT_MS = 45_000;
const DEFAULT_DISK_SCAN_CONCURRENCY = 2;
const MAX_SUBAGENT_IDS = 12_000;
const MAX_NEGATIVE_CACHE = 1_000;
const NEGATIVE_CACHE_TTL_MS = 60_000;
const MAX_TIMEOUT_BACKOFF = 1_000;
const TIMEOUT_BACKOFF_TTL_MS = 30_000;
const MAX_KNOWN_ROOT_IDS = 200;
const MAX_OLDER_ROOT_CACHE = 2_000;
const PREFER_DISK_TTL_MS = 10 * 60_000;
const SNAPSHOT_TTL_MS = 60_000;
const MAX_DIR_ENTRIES = 30_000;
const MAX_DISK_PROBE_IDS = 250;
const DISK_INDEX_THRESHOLD = 30;
const OWNERSHIP_PROBE_COUNT = 3;
const PER_ID_TIMEOUT_MS = 3_000;
const SOFT_STOP_RESERVE_MS = 500;
const FOREGROUND_DISCOVERY_CAP_MS = 4_500;
const FRESH_NEW_ROOT_PROBE = 5;
const CALLER_SEED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CALLER_SEED_MAX_FILES = 256;
const CALLER_SEED_MAX_IDS = 32;
const CALLER_EVENT_MAX_BYTES = 8_192;
const BACKFILL_MAX_CONSECUTIVE_TIMEOUTS = 3;
const ASYNC_SCAN_CHUNK_SIZE = 32;
const CSRF_TOKEN_RE = /^[\x21-\x7e]+$/;
const CALLER_EVENT_FILE_RE = /^(?:ses-[0-9a-f]{16}|ptu-\d{13,}-[0-9a-f]{8,24})\.json$/;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const SURFACE_DIRS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|db-wal|pb)$/i;
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/i;
const PRE_DELIVERY_AUTH_ERROR = /\b(?:unauthenticated|permission[_ ]?denied)\b/i;
const PRE_DELIVERY_CONNECT_ERROR = /(?:connect(?:ex)?:?\s*connection refused|\bECONNREFUSED\b)/i;
const PRE_DELIVERY_CLI_ERROR = /(?:\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]?argument|not[_ ]?found|failed[_ ]?precondition|unimplemented|unknown flag|flag provided but not defined|required argument|requires at least|accepts \d+ arg)\b|\busage:)/i;
const PRE_SPAWN_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ENOEXEC', 'ENAMETOOLONG', 'E2BIG']);
const FATAL_LS_REASONS = new Set(['route_unavailable', 'access_denied', 'protocol_incompatible']);
const SAFE_ERR_CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const CONNECT_ERROR_CODES = new Set([
  'canceled', 'unknown', 'invalid_argument', 'deadline_exceeded', 'not_found', 'already_exists',
  'permission_denied', 'resource_exhausted', 'failed_precondition', 'aborted', 'out_of_range',
  'unimplemented', 'internal', 'unavailable', 'data_loss', 'unauthenticated',
]);
const VALID_TARGET_STATUSES = new Set(['idle', 'running', 'cancelling', 'unknown']);
const SEND_FALLBACK_SENTINEL = Object.freeze({ __sendFallback: true });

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

function pinnedTaskkillPath(env = process.env) {
  let raw;
  if (env && typeof env === 'object') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'SYSTEMROOT') raw = env[key];
    }
  }
  const candidate = typeof raw === 'string' && raw.trim() && !/[\r\n\0]/.test(raw)
    ? path.win32.normalize(raw.trim())
    : '';
  const systemRoot = candidate && WIN32_DRIVE_ABS.test(candidate) ? candidate : 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'taskkill.exe');
}

function terminateChild(child, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!child) return;
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return;
  const pid = child.pid;
  const hasValidPid = Number.isInteger(pid) && pid > 0;
  if (platform === 'win32' && hasValidPid) {
    let fallbackDone = false;
    let fallbackTimer = null;
    const clearFallbackTimer = () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    const fallbackKill = () => {
      if (fallbackDone) return;
      fallbackDone = true;
      clearFallbackTimer();
      if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return;
      try { child.kill?.(); } catch { /* already exited */ }
    };
    let killer;
    try {
      killer = spawnImpl(pinnedTaskkillPath(process.env), ['/T', '/F', '/PID', String(pid)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: scrubChildEnv(process.env),
      });
    } catch {
      fallbackKill();
      return;
    }
    if (!killer) {
      fallbackKill();
      return;
    }
    fallbackTimer = setTimeout(fallbackKill, 1_500);
    fallbackTimer.unref?.();
    child.once?.('exit', () => {
      fallbackDone = true;
      clearFallbackTimer();
    });
    const onKillerExit = code => {
      if (code !== 0) fallbackKill();
    };
    if (typeof killer.once === 'function') {
      killer.once('error', fallbackKill);
      killer.once('exit', onKillerExit);
    } else if (typeof killer.on === 'function') {
      killer.on('error', fallbackKill);
      killer.on('exit', onKillerExit);
    }
    killer.unref?.();
    return;
  }
  try { child.kill?.(); } catch { /* best-effort kill */ }
  if (!hasValidPid) return;
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return;
  const sigkillTimer = setTimeout(() => {
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return;
    try { child.kill?.('SIGKILL'); } catch { /* already exited */ }
  }, 1_500);
  sigkillTimer.unref?.();
  child.once?.('exit', () => clearTimeout(sigkillTimer));
}

function classifySpawnError(error) {
  const code = safeErrCode(error);
  const isSpawnSyscall = typeof error?.syscall === 'string' && error.syscall.startsWith('spawn');
  if ((isSpawnSyscall || PRE_SPAWN_ERROR_CODES.has(code)) && !error?.killed && !error?.signal) {
    if (code === 'ENAMETOOLONG' || code === 'E2BIG') {
      return failure(`Message exceeds the operating system command-line length limit for Antigravity delivery (${code}).`, 'queued_message_too_long', { deliveryUnknown: false });
    }
    return failure(`Antigravity executable could not be started${code ? ` (${code})` : ''}.`, 'route_unavailable', { deliveryUnknown: false });
  }
  return null;
}

function isStrictLoopbackIp(address) {
  if (typeof address !== 'string') return false;
  const family = net.isIP(address);
  if (family === 4) return address === '127.0.0.1';
  if (family === 6) return address === '::1';
  return false;
}

function verifiedLoopbackLookup(lookupImpl) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : (options || {});
    const cb = typeof options === 'function' ? options : callback;
    const rejectNonLoopback = () => {
      const err = failure('Antigravity Language Server localhost resolved to a non-loopback address.', 'route_unverified', { deliveryUnknown: false });
      err.code = 'ANTIGRAVITY_NON_LOOPBACK';
      return cb(err);
    };
    const check = (err, address, family) => {
      if (err) return cb(err);
      if (opts.all) {
        if (!Array.isArray(address) || address.length === 0 || !address.every(entry => entry && isStrictLoopbackIp(entry.address))) {
          return rejectNonLoopback();
        }
        return cb(null, address);
      }
      if (!isStrictLoopbackIp(address)) {
        return rejectNonLoopback();
      }
      return cb(null, address, family);
    };
    const runLookup = lookupImpl ?? dns.lookup;
    runLookup(hostname, opts, check);
  };
}

export function validateLoopbackAddress(lsAddress) {
  if (typeof lsAddress !== 'string' || !lsAddress || /[\s\r\n\0]/.test(lsAddress)) {
    throw failure('Antigravity Language Server address must be a loopback host:port (localhost, 127.0.0.1, or [::1]).', 'invalid_argument');
  }
  const match = LOOPBACK_RE.exec(lsAddress);
  if (!match) {
    throw failure('Antigravity Language Server address must be a loopback host:port (localhost, 127.0.0.1, or [::1]).', 'invalid_argument');
  }
  const rawHost = match[1].toLowerCase();
  const port = Number.parseInt(match[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw failure('Antigravity Language Server port must be between 1 and 65535.', 'invalid_argument');
  }
  const host = rawHost === '[::1]' ? '::1' : rawHost;
  const address = `${rawHost}:${port}`;
  return { host, port, address };
}

export function validateCsrfToken(csrfToken) {
  if (typeof csrfToken !== 'string' || !CSRF_TOKEN_RE.test(csrfToken)) {
    throw failure('Antigravity CSRF token is missing or invalid.', 'invalid_argument');
  }
  return csrfToken;
}

function validateConversationId(conversationId) {
  if (typeof conversationId !== 'string') {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  const trimmed = conversationId.trim();
  if (!trimmed || conversationId !== trimmed || /[\r\n\0]/.test(conversationId) || trimmed.startsWith('-')) {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  try {
    return ownerId(trimmed);
  } catch {
    throw failure('Invalid Antigravity conversation ID.', 'invalid_argument');
  }
}

export function normalizeAntigravityStatus(runState) {
  if (runState === 'RUN_STATE_IDLE') return 'idle';
  if (runState === 'RUN_STATE_RUNNING') return 'running';
  if (runState === 'RUN_STATE_CANCELLING') return 'cancelling';
  return 'unknown';
}

function normalizeUpdatedAt(value) {
  if (typeof value === 'string') return sanitizeSingleLine(value, 64, '');
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeConversationRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = raw.conversationId ?? raw.conversation_id ?? raw.id ?? fallbackId;
  let id;
  try {
    id = validateConversationId(rawId);
  } catch {
    return null;
  }
  const titleSource = (typeof raw.annotations?.title === 'string' && raw.annotations.title.trim())
    ? raw.annotations.title
    : (typeof raw.state?.summary === 'string' && raw.state.summary.trim())
      ? raw.state.summary
      : (typeof raw.title === 'string' ? raw.title : '');
  const runState = raw.state?.runState ?? raw.runState ?? raw.state?.status ?? raw.status;
  const projectRaw = raw.metadata?.projectId ?? raw.metadata?.project_id ?? raw.projectId ?? raw.project_id ?? raw.annotations?.projectId ?? raw.state?.projectId;
  const updatedRaw = raw.state?.updateTime ?? raw.state?.update_time ?? raw.state?.updatedAt ?? raw.state?.updated_at
    ?? raw.updateTime ?? raw.update_time ?? raw.updatedAt ?? raw.updated_at
    ?? raw.annotations?.updatedAt ?? raw.metadata?.createTime ?? raw.metadata?.create_time;
  const archived = Boolean(raw.annotations?.archived ?? raw.archived);
  // Empty proto3 defaults must not mask a parent or a different root on another alias.
  const present = value => value !== undefined && value !== null && value !== '';
  const isSubagent = [raw.metadata, raw].some(source =>
    [source?.parentConversationId, source?.parent_conversation_id].some(present) ||
    [source?.rootConversationId, source?.root_conversation_id].some(root =>
      present(root) && (typeof root !== 'string' || /[\r\n\0]/.test(root) || root.trim() !== id)));
  return {
    conversation_id: id,
    title: sanitizeSingleLine(titleSource, 200, ''),
    status: normalizeAntigravityStatus(runState),
    archived,
    isSubagent,
    project_id: typeof projectRaw === 'string' ? sanitizeSingleLine(projectRaw, 200, '') : '',
    updated_at: normalizeUpdatedAt(updatedRaw),
  };
}

function addBoundedSet(set, value, max) {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function setBoundedMap(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function createAntigravityListState() {
  const state = {
    subagentIds: new Set(),
    archivedCache: new Map(),
    notFoundCache: new Map(),
    timeoutBackoffCache: new Map(),
    knownRootIds: new Set(),
    knownRootMtimes: new Map(),
    olderRootCache: new Map(),
    backfillBackedOffUntil: 0,
    preferDiskIndexUntil: 0,
    boundConversationsDir: null,
    lastSnapshot: null,
    recordKnownRoot(id, mtimeMs) {
      if (typeof id !== 'string') return false;
      const trimmed = id.trim();
      if (!trimmed || state.subagentIds.has(trimmed)) return false;
      const hasMtime = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs);
      const effectiveMtime = hasMtime ? mtimeMs : Date.now();
      if (state.knownRootIds.has(trimmed)) {
        const prev = state.knownRootMtimes.get(trimmed);
        state.knownRootMtimes.set(trimmed, hasMtime ? effectiveMtime : Math.max(prev ?? 0, effectiveMtime));
        state.olderRootCache.delete(trimmed);
        state.knownRootIds.delete(trimmed);
        state.knownRootIds.add(trimmed);
        return true;
      }
      if (state.knownRootIds.size >= MAX_KNOWN_ROOT_IDS) {
        let minId = null;
        let minMtime = Infinity;
        for (const existingId of state.knownRootIds) {
          const existingMtime = state.knownRootMtimes.get(existingId) ?? -Infinity;
          if (existingMtime < minMtime) {
            minMtime = existingMtime;
            minId = existingId;
          }
        }
        if (hasMtime ? effectiveMtime <= minMtime : effectiveMtime < minMtime) {
          setBoundedMap(state.olderRootCache, trimmed, { mtimeMs: effectiveMtime, checkedAt: performance.now() }, MAX_OLDER_ROOT_CACHE);
          return false;
        }
        if (minId !== null) {
          state.knownRootIds.delete(minId);
          state.knownRootMtimes.delete(minId);
          if (Number.isFinite(minMtime)) {
            setBoundedMap(state.olderRootCache, minId, { mtimeMs: minMtime, checkedAt: performance.now() }, MAX_OLDER_ROOT_CACHE);
          }
        }
      }
      state.olderRootCache.delete(trimmed);
      state.knownRootIds.add(trimmed);
      state.knownRootMtimes.set(trimmed, effectiveMtime);
      return true;
    },
    clearSnapshot() {
      state.lastSnapshot = null;
    },
    snapshotIfFresh(maxAgeMs = SNAPSHOT_TTL_MS) {
      if (!state.lastSnapshot || !Array.isArray(state.lastSnapshot.conversations)) return null;
      const age = performance.now() - state.lastSnapshot.capturedAt;
      if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return null;
      return state.lastSnapshot.conversations;
    },
  };
  return state;
}

function forgetRoot(state, id) {
  if (!state) return;
  state.knownRootIds.delete(id);
  state.knownRootMtimes?.delete(id);
  state.olderRootCache?.delete(id);
  // A partial scan may retain unrelated rows, but a definitive change in
  // visibility must survive every later timeout, including after cache eviction.
  const rows = state.lastSnapshot?.conversations;
  if (rows?.some(row => row.conversation_id === id)) {
    state.lastSnapshot = { ...state.lastSnapshot, conversations: rows.filter(row => row.conversation_id !== id) };
  }
}

function recordSubagentId(state, id) {
  if (!state || typeof id !== 'string' || !id) return;
  forgetRoot(state, id);
  state.archivedCache.delete(id);
  state.notFoundCache.delete(id);
  state.timeoutBackoffCache?.delete(id);
  addBoundedSet(state.subagentIds, id, MAX_SUBAGENT_IDS);
}

function recordNegativeCache(cache, id, mtimeMs, now, max = MAX_NEGATIVE_CACHE) {
  if (!cache || typeof id !== 'string' || !id || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return;
  setBoundedMap(cache, id, { mtimeMs, checkedAt: now }, max);
}

function hasFreshNegativeCache(cache, id, mtimeMs, now, ttlMs = NEGATIVE_CACHE_TTL_MS) {
  if (!cache) return false;
  const entry = cache.get(id);
  if (!entry) return false;
  if (entry.mtimeMs !== mtimeMs || now - entry.checkedAt > ttlMs || now < entry.checkedAt) {
    cache.delete(id);
    return false;
  }
  return true;
}

function hasFreshCacheTime(cache, id, now, ttlMs = NEGATIVE_CACHE_TTL_MS) {
  if (!cache) return false;
  const entry = cache.get(id);
  if (!entry) return false;
  if (now - entry.checkedAt > ttlMs || now < entry.checkedAt) {
    cache.delete(id);
    return false;
  }
  return true;
}

function hasFreshOlderRootCache(cache, id, mtimeMs) {
  if (!cache || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return false;
  const entry = cache.get(id);
  if (!entry) return false;
  if (entry.mtimeMs !== mtimeMs) {
    cache.delete(id);
    return false;
  }
  return true;
}

function readEnvValue(env, name, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    const match = Object.keys(env).findLast(k => k.toUpperCase() === upper);
    return match !== undefined && typeof env[match] === 'string' ? env[match].trim() : '';
  }
  return typeof env[name] === 'string' ? env[name].trim() : '';
}

function envMatchesTargetLs(env, lsAddress, platform) {
  const envLs = readEnvValue(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
  if (!envLs) return true;
  try {
    const a = validateLoopbackAddress(envLs);
    const b = validateLoopbackAddress(lsAddress);
    return a.port === b.port && (
      a.host === b.host ||
      ((a.host === 'localhost' || a.host === '127.0.0.1') && (b.host === 'localhost' || b.host === '127.0.0.1'))
    );
  } catch {
    return false;
  }
}

function stripAppDataDir(env, platform) {
  if (!env || typeof env !== 'object') return env;
  const copy = {};
  for (const key of Object.keys(env)) {
    const isAppData = platform === 'win32'
      ? key.toUpperCase() === 'ANTIGRAVITY_APP_DATA_DIR'
      : key === 'ANTIGRAVITY_APP_DATA_DIR';
    if (!isAppData) copy[key] = env[key];
  }
  return copy;
}

function candidateConversationDirs({ env, platform = process.platform } = {}) {
  if (!env || typeof env !== 'object') return { explicitAppData: false, dirs: [] };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rawAppData = readEnvValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform);
  if (rawAppData && isLocalAbsolutePath(rawAppData, platform)) {
    const normalized = pathMod.normalize(rawAppData);
    return { explicitAppData: true, dirs: [pathMod.join(normalized, 'conversations')] };
  }
  const home = (platform === 'win32'
    ? [readEnvValue(env, 'USERPROFILE', platform), readEnvValue(env, 'HOME', platform)]
    : [readEnvValue(env, 'HOME', platform), readEnvValue(env, 'USERPROFILE', platform)]
  ).find(value => value && isLocalAbsolutePath(value, platform));
  if (home) {
    const normalizedHome = pathMod.normalize(home);
    return {
      explicitAppData: false,
      dirs: SURFACE_DIRS.map(surface => pathMod.join(normalizedHome, '.gemini', surface, 'conversations')),
    };
  }
  return { explicitAppData: false, dirs: [] };
}

function isSafeConversationsDir(dir, platform) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return false;
  }
  return true;
}

function scanDirCandidateIds(dir, platform, { skipIds } = {}) {
  if (!isSafeConversationsDir(dir, platform)) return { candidates: [], skippedCount: 0 };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { candidates: [], skippedCount: 0 };
  }
  const byId = new Map();
  const skippedIds = skipIds?.size > 0 ? new Set() : null;
  const limit = Math.min(dirents.length, MAX_DIR_ENTRIES);
  for (let i = 0; i < limit; i++) {
    const entry = dirents[i];
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = UUID_FILE_RE.exec(entry.name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    if (skippedIds && skipIds.has(id)) {
      skippedIds.add(id);
      continue;
    }
    const filePath = pathMod.join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const prev = byId.get(id);
    if (prev === undefined || stat.mtimeMs > prev) {
      byId.set(id, stat.mtimeMs);
    }
  }
  const candidates = [];
  for (const [id, mtimeMs] of byId.entries()) {
    candidates.push({ id, mtimeMs });
  }
  candidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return { candidates, skippedCount: skippedIds ? skippedIds.size : 0 };
}

async function isSafeConversationsDirAsync(dir, platform) {
  let stat;
  try {
    stat = await fs.promises.lstat(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return false;
  }
  return true;
}

async function scanDirCandidateIdsAsync(dir, platform, { shouldSkipId, signal, waitForIdle, chunkSize = ASYNC_SCAN_CHUNK_SIZE, stopAfterFirst = false } = {}) {
  throwIfStopped(signal);
  if (waitForIdle) await waitForIdle(signal);
  throwIfStopped(signal);
  if (!await isSafeConversationsDirAsync(dir, platform)) return { candidates: [], skippedCount: 0 };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let dirents;
  try {
    dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return { candidates: [], skippedCount: 0 };
  }
  throwIfStopped(signal);
  const byId = new Map();
  const skippedIds = shouldSkipId ? new Set() : null;
  const limit = Math.min(dirents.length, MAX_DIR_ENTRIES);
  const batchSize = Math.max(1, Math.trunc(chunkSize || ASYNC_SCAN_CHUNK_SIZE));
  const toStat = [];
  for (let i = 0; i < limit; i++) {
    const entry = dirents[i];
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = UUID_FILE_RE.exec(entry.name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    if (skippedIds && shouldSkipId(id)) {
      skippedIds.add(id);
      continue;
    }
    toStat.push({ id, filePath: pathMod.join(dir, entry.name) });
  }
  if (stopAfterFirst) {
    for (let i = 0; i < toStat.length; i++) {
      throwIfStopped(signal);
      if (i > 0 && i % batchSize === 0) {
        await new Promise(resolve => setImmediate(resolve));
        throwIfStopped(signal);
        if (waitForIdle) await waitForIdle(signal);
        throwIfStopped(signal);
      }
      const item = toStat[i];
      try {
        const stat = await fs.promises.lstat(item.filePath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          return { candidates: [{ id: item.id, mtimeMs: stat.mtimeMs }], skippedCount: skippedIds ? skippedIds.size : 0 };
        }
      } catch {
        continue;
      }
    }
    return { candidates: [], skippedCount: skippedIds ? skippedIds.size : 0 };
  }
  for (let offset = 0; offset < toStat.length; offset += batchSize) {
    throwIfStopped(signal);
    if (offset > 0) {
      await new Promise(resolve => setImmediate(resolve));
      throwIfStopped(signal);
      if (waitForIdle) await waitForIdle(signal);
      throwIfStopped(signal);
    }
    const slice = toStat.slice(offset, offset + batchSize);
    const stats = await Promise.all(slice.map(async item => {
      if (skippedIds && shouldSkipId(item.id)) {
        skippedIds.add(item.id);
        return null;
      }
      try {
        const stat = await fs.promises.lstat(item.filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) return null;
        return { id: item.id, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    }));
    for (const result of stats) {
      if (!result) continue;
      const prev = byId.get(result.id);
      if (prev === undefined || result.mtimeMs > prev) {
        byId.set(result.id, result.mtimeMs);
      }
    }
  }
  throwIfStopped(signal);
  const candidates = [];
  for (const [id, mtimeMs] of byId.entries()) {
    candidates.push({ id, mtimeMs });
  }
  candidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return { candidates, skippedCount: skippedIds ? skippedIds.size : 0 };
}

function isPrivateBridgeDir(dir, platform) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (platform !== 'win32' && typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    return false;
  }
  return true;
}

function readRecentCallerConversationIds({
  stateDir,
  platform = process.platform,
  maxAgeMs = CALLER_SEED_MAX_AGE_MS,
  now = Date.now(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) return [];
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolvedRoot = pathMod.resolve(stateDir);
  if (!isPrivateBridgeDir(resolvedRoot, platform)) return [];
  const callersDir = pathMod.join(resolvedRoot, 'antigravity-callers');
  if (!isPrivateBridgeDir(callersDir, platform)) return [];
  let dirents;
  try {
    dirents = fs.readdirSync(callersDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const byId = new Map();
  let matchedFiles = 0;
  for (let i = 0; i < dirents.length && matchedFiles < CALLER_SEED_MAX_FILES; i++) {
    const entry = dirents[i];
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!CALLER_EVENT_FILE_RE.test(entry.name)) continue;
    matchedFiles++;
    const filePath = pathMod.join(callersDir, entry.name);
    try {
      const parsed = readBoundedJson(filePath, CALLER_EVENT_MAX_BYTES, {
        validate: value => value,
        invalid: phase => new Error(phase),
      });
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (parsed.schemaVersion !== 1) continue;
      if (!Number.isSafeInteger(parsed.recordedAt) || parsed.recordedAt <= 0) continue;
      if (now - parsed.recordedAt > maxAgeMs || parsed.recordedAt - now > 60_000) continue;
      const validId = validateConversationId(parsed.conversationId).toLowerCase();
      const prev = byId.get(validId);
      if (prev === undefined || parsed.recordedAt > prev) {
        byId.set(validId, parsed.recordedAt);
      }
    } catch {
      // Best-effort seed hint only; ignore transient, rotated, or malformed files.
    }
  }
  return [...byId.entries()]
    .sort((left, right) => (right[1] - left[1]) || left[0].localeCompare(right[0]))
    .slice(0, CALLER_SEED_MAX_IDS)
    .map(([id]) => id);
}

async function hasAnyDiskCandidateAsync({ env, platform = process.platform, signal, waitForIdle, chunkSize } = {}) {
  const { dirs } = candidateConversationDirs({ env, platform });
  for (const dir of dirs) {
    const { candidates } = await scanDirCandidateIdsAsync(dir, platform, {
      signal,
      waitForIdle,
      chunkSize,
      stopAfterFirst: true,
    });
    if (candidates.length > 0) return true;
  }
  return false;
}

async function discoverDiskCandidateIdsAsync({ env, platform = process.platform, shouldSkipId, signal, waitForIdle, chunkSize } = {}) {
  const { explicitAppData, dirs } = candidateConversationDirs({ env, platform });
  const surfaces = [];
  const combined = new Map();
  let totalSkipped = 0;
  for (const dir of dirs) {
    const { candidates, skippedCount } = await scanDirCandidateIdsAsync(dir, platform, {
      shouldSkipId,
      signal,
      waitForIdle,
      chunkSize,
    });
    if (candidates.length === 0 && skippedCount === 0) continue;
    surfaces.push({ dir, candidates, ...(skippedCount > 0 ? { skippedCount } : {}) });
    totalSkipped += skippedCount;
    for (const item of candidates) {
      const prev = combined.get(item.id);
      if (prev === undefined || item.mtimeMs > prev) {
        combined.set(item.id, item.mtimeMs);
      }
    }
  }
  const candidates = surfaces.length === 1
    ? surfaces[0].candidates
    : [...combined.entries()]
        .map(([id, mtimeMs]) => ({ id, mtimeMs }))
        .sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return { explicitAppData, surfaces, candidates, ...(totalSkipped > 0 ? { skippedCount: totalSkipped } : {}) };
}

export function discoverDiskCandidateIds({ env, platform = process.platform, skipIdsByDir } = {}) {
  const { explicitAppData, dirs } = candidateConversationDirs({ env, platform });
  const surfaces = [];
  const combined = new Map();
  let totalSkipped = 0;
  for (const dir of dirs) {
    const skipIds = skipIdsByDir?.get(dir);
    const { candidates, skippedCount } = scanDirCandidateIds(dir, platform, { skipIds });
    if (candidates.length === 0 && skippedCount === 0) continue;
    surfaces.push({ dir, candidates, ...(skippedCount > 0 ? { skippedCount } : {}) });
    totalSkipped += skippedCount;
    for (const item of candidates) {
      const prev = combined.get(item.id);
      if (prev === undefined || item.mtimeMs > prev) {
        combined.set(item.id, item.mtimeMs);
      }
    }
  }
  const candidates = surfaces.length === 1
    ? surfaces[0].candidates
    : [...combined.entries()]
        .map(([id, mtimeMs]) => ({ id, mtimeMs }))
        .sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return { explicitAppData, surfaces, candidates, ...(totalSkipped > 0 ? { skippedCount: totalSkipped } : {}) };
}

function parseUpdatedAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  return Date.parse(value);
}

function sortDiskScanRoots(entries) {
  const indexed = entries.map((entry, index) => ({
    conv: entry.conv,
    mtimeMs: entry.mtimeMs ?? 0,
    index,
    updatedMs: parseUpdatedAtMs(entry.conv.updated_at),
  }));
  indexed.sort((left, right) => {
    const leftFinite = Number.isFinite(left.updatedMs);
    const rightFinite = Number.isFinite(right.updatedMs);
    if (leftFinite && rightFinite) {
      if (right.updatedMs !== left.updatedMs) return right.updatedMs - left.updatedMs;
      if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
      return left.index - right.index;
    }
    if (leftFinite !== rightFinite) return leftFinite ? -1 : 1;
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.index - right.index;
  });
  return indexed.map(item => item.conv);
}

function toPublicListConversation(record) {
  const { archived: _archived, isSubagent: _isSubagent, ...visible } = record;
  return visible;
}

function isFatalLsError(error) {
  return (typeof error?.reason === 'string' && FATAL_LS_REASONS.has(error.reason)) ||
    error?.code === 'ANTIGRAVITY_NON_LOOPBACK';
}

const NOT_FOUND_SENTINEL = Object.freeze({ __notFound: true });

async function connectRpc({ lsAddress, csrfToken, method, payload, signal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, expectNotFound = false }) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied', { deliveryUnknown: false });
  }
  const { host, port } = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  const rem = remainingMs(signal);
  if (rem <= 0) throwIfStopped(signal);
  const signalBinds = Number.isFinite(rem) && rem <= timeoutMs;
  const waitMs = Math.max(1, Math.min(timeoutMs, rem));
  const startedAt = performance.now();

  const result = await diagSpan({
    comp: 'antigravity',
    phase: 'ls_rpc',
    transport: 'direct',
    budget_ms: Math.round(waitMs),
  }, span => new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        req.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };

    const req = http.request({
      agent: false,
      host,
      port,
      method: 'POST',
      path: `/product.v1.ConversationService/${method}`,
      lookup: verifiedLoopbackLookup(),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
        'Content-Length': body.length,
      },
    }, res => {
      if (res.socket?.remoteAddress && !isStrictLoopbackIp(res.socket.remoteAddress)) {
        span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
        const err = failure(`Antigravity Language Server connection for ${method} resolved to a non-loopback address.`, 'route_unverified', { deliveryUnknown: false });
        err.code = 'ANTIGRAVITY_NON_LOOPBACK';
        return finish(err);
      }
      const chunks = [];
      let totalBytes = 0;
      const statusCode = res.statusCode ?? 0;
      span.annotate({ http_status: statusCode });
      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          span.annotate({ detail: 'ls_invalid_json' });
          finish(failure(`Antigravity Language Server response for ${method} exceeded the size limit (HTTP ${statusCode}).`, 'protocol_incompatible'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', err => {
        const errCode = safeErrCode(err);
        span.annotate({
          ...(errCode ? { err_code: errCode } : {}),
          detail: 'ls_connect_error',
        });
        const meta = [errCode, statusCode ? `HTTP ${statusCode}` : '', formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
        finish(failure(`Antigravity Language Server connection failed while reading ${method} (${meta}).`, 'route_unavailable'));
      });
      res.on('end', () => {
        if (settled) return;
        if (statusCode === 401 || statusCode === 403) {
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure(`Antigravity Language Server denied access for ${method} (HTTP ${statusCode}).`, 'access_denied'));
        }
        const isGatewayUnavailable = statusCode === 502 || statusCode === 503 || statusCode === 504;
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
        } catch {
          if (isGatewayUnavailable) {
            span.annotate({ detail: 'ls_http_error' });
            return finish(failure(`Antigravity Language Server is unavailable for ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unavailable'));
          }
          if (statusCode === 408) {
            span.annotate({ detail: 'ls_rpc_timeout' });
            return finish(failure(`Antigravity Language Server timed out for ${method} (HTTP 408, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unverified'));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned invalid UTF-8 for ${method} (HTTP ${statusCode}).`, 'protocol_incompatible'));
        }
        let parsed;
        try {
          if (!text.trim()) {
            if (statusCode === 404) {
              span.annotate({ detail: 'ls_unimplemented' });
              return finish(failure(`Antigravity Language Server returned an empty HTTP 404 response for ${method}.`, 'protocol_incompatible'));
            }
            parsed = {};
          } else {
            parsed = JSON.parse(text);
          }
        } catch {
          if (isGatewayUnavailable) {
            span.annotate({ detail: 'ls_http_error' });
            return finish(failure(`Antigravity Language Server is unavailable for ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unavailable'));
          }
          if (statusCode === 408) {
            span.annotate({ detail: 'ls_rpc_timeout' });
            return finish(failure(`Antigravity Language Server timed out for ${method} (HTTP 408, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unverified'));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned invalid JSON for ${method} (HTTP ${statusCode}).`, 'protocol_incompatible'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          if (isGatewayUnavailable) {
            span.annotate({ detail: 'ls_http_error' });
            return finish(failure(`Antigravity Language Server is unavailable for ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unavailable'));
          }
          if (statusCode === 408) {
            span.annotate({ detail: 'ls_rpc_timeout' });
            return finish(failure(`Antigravity Language Server timed out for ${method} (HTTP 408, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unverified'));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned an unexpected response shape for ${method} (HTTP ${statusCode}).`, 'protocol_incompatible'));
        }
        const validatedRpcCode = CONNECT_ERROR_CODES.has(parsed.code) ? parsed.code : undefined;
        if (parsed.code === 'unimplemented') {
          span.annotate({ detail: 'ls_unimplemented' });
          return finish(failure(`Antigravity Language Server does not implement ${method}.`, 'protocol_incompatible', { rpcCode: 'unimplemented' }));
        }
        if (parsed.code === 'not_found') {
          if (expectNotFound) {
            span.annotate({ ok: true, lvl: 'debug', detail: 'ls_not_found' });
            return finish(null, NOT_FOUND_SENTINEL);
          }
          span.annotate({ detail: 'ls_not_found' });
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true, rpcCode: 'not_found' }));
        }
        if (parsed.code === 'unauthenticated' || parsed.code === 'permission_denied') {
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure(`Antigravity Language Server denied access for ${method} (HTTP ${statusCode}).`, 'access_denied', { rpcCode: parsed.code }));
        }
        if (parsed.code === 'deadline_exceeded' || statusCode === 408) {
          span.annotate({ detail: 'ls_rpc_timeout' });
          return finish(failure(`Antigravity Language Server timed out for ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unverified', {
            ...(validatedRpcCode ? { rpcCode: validatedRpcCode } : {}),
          }));
        }
        if (parsed.code === 'unavailable') {
          span.annotate({ detail: 'ls_http_error' });
          return finish(failure(`Antigravity Language Server is unavailable for ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, 'route_unavailable', {
            rpcCode: 'unavailable',
          }));
        }
        if (statusCode === 404) {
          span.annotate({ detail: 'ls_unimplemented' });
          return finish(failure(`Antigravity Language Server does not support ${method} (HTTP 404).`, 'protocol_incompatible', {
            ...(validatedRpcCode ? { rpcCode: validatedRpcCode } : {}),
          }));
        }
        if (statusCode < 200 || statusCode >= 300) {
          span.annotate({ detail: 'ls_http_error' });
          const reason = isGatewayUnavailable
            ? 'route_unavailable'
            : 'request_rejected';
          return finish(failure(`Antigravity Language Server rejected ${method} (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)}).`, reason, {
            ...(validatedRpcCode ? { rpcCode: validatedRpcCode } : {}),
          }));
        }
        finish(null, parsed);
      });
    });

    const onAbort = () => {
      if (signal?.reason?.code === 'BRIDGE_DEADLINE') {
        span.annotate({ detail: 'ls_rpc_timeout' });
      }
      finish(stopError(signal));
    };
    timer = signalBinds ? null : setTimeout(() => {
      if (signal?.aborted || remainingMs(signal) <= 0) {
        if (signal?.reason?.code === 'BRIDGE_DEADLINE' || remainingMs(signal) <= 0) {
          span.annotate({ detail: 'ls_rpc_timeout' });
        }
        let stopped;
        try { throwIfStopped(signal); } catch (err) { stopped = err; }
        finish(stopped ?? stopError(signal));
        return;
      }
      span.annotate({ detail: 'ls_rpc_timeout' });
      finish(failure(`Antigravity Language Server did not answer ${method} within ${formatElapsedSeconds(performance.now() - startedAt)}.`, 'route_unverified'));
    }, Math.max(1, Math.ceil(timeoutMs)));
    timer?.unref?.();

    req.on('error', err => {
      if (signal?.aborted) return finish(stopError(signal));
      if (err?.code === 'ANTIGRAVITY_NON_LOOPBACK') {
        span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
        return finish(err);
      }
      const errCode = safeErrCode(err);
      span.annotate({
        ...(errCode ? { err_code: errCode } : {}),
        detail: 'ls_connect_error',
      });
      finish(failure(`Antigravity Language Server is not reachable for ${method}${errCode ? ` (${errCode})` : ''}.`, 'route_unavailable'));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    const onSocket = socket => {
      const verifyAndSend = () => {
        if (settled || socket.destroyed || socket.errored) return;
        if (!isStrictLoopbackIp(socket.remoteAddress)) {
          span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
          const err = failure(`Antigravity Language Server connection for ${method} resolved to a non-loopback address.`, 'route_unverified', { deliveryUnknown: false });
          err.code = 'ANTIGRAVITY_NON_LOOPBACK';
          return finish(err);
        }
        req.end(body);
      };
      if (socket.destroyed || socket.errored) return;
      if (socket.connecting === false) verifyAndSend();
      else socket.once('connect', verifyAndSend);
    };
    if (req.socket) onSocket(req.socket);
    else req.on('socket', onSocket);
  }));
  if (result === NOT_FOUND_SENTINEL) {
    throw failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true, rpcCode: 'not_found' });
  }
  return result;
}

function listRecords(parsed) {
  if (Array.isArray(parsed.conversations)) return parsed.conversations;
  // A proto3 empty repeated field may be omitted. An unrelated JSON object is not an empty list.
  if (Object.keys(parsed).every(key => key === 'nextPageToken' || key === 'next_page_token')) return [];
  throw failure('Antigravity ListConversations response has an unexpected schema.', 'protocol_incompatible');
}

async function listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs, state, metrics }) {
  const parsed = await connectRpc({
    lsAddress,
    csrfToken,
    method: 'ListConversations',
    payload: { pageSize: limit, includeArchived: false },
    signal,
    timeoutMs,
  });
  const rawList = listRecords(parsed);
  const conversations = [];
  const warnings = [];
  let skipped = 0;
  let filteredOut = 0;
  for (const item of rawList) {
    const normalized = normalizeConversationRecord(item);
    if (!normalized) {
      skipped++;
      filteredOut++;
      continue;
    }
    if (normalized.isSubagent) {
      recordSubagentId(state, normalized.conversation_id);
      filteredOut++;
      continue;
    }
    if (normalized.archived) {
      forgetRoot(state, normalized.conversation_id);
      filteredOut++;
      continue;
    }
    const visible = toPublicListConversation(normalized);
    conversations.push(visible);
    const updatedMs = parseUpdatedAtMs(visible.updated_at);
    state?.recordKnownRoot(visible.conversation_id, Number.isFinite(updatedMs) ? updatedMs : undefined);
    if (conversations.length >= limit) break;
  }
  if (metrics) {
    metrics.scanned += rawList.length;
    metrics.skipped += filteredOut;
  }
  const issues = [];
  if (skipped > 0) {
    warnings.push('Some Antigravity conversation records were malformed and omitted.');
    issues.push({ source: 'antigravity', reason: 'protocol_incompatible' });
  }
  return { conversations, warnings, ...(issues.length ? { issues } : {}) };
}

function applyScannedRecord({ record, mtimeMs, state, roots, seenRoots, now }) {
  if (record.isSubagent) {
    recordSubagentId(state, record.conversation_id);
    return;
  }
  if (record.archived) {
    forgetRoot(state, record.conversation_id);
    state?.timeoutBackoffCache?.delete(record.conversation_id);
    recordNegativeCache(state?.archivedCache, record.conversation_id, mtimeMs, now);
    return;
  }
  state?.recordKnownRoot(record.conversation_id, mtimeMs);
  state?.archivedCache.delete(record.conversation_id);
  state?.notFoundCache.delete(record.conversation_id);
  state?.timeoutBackoffCache?.delete(record.conversation_id);
  if (!seenRoots.has(record.conversation_id)) {
    seenRoots.add(record.conversation_id);
    roots.push({ conv: toPublicListConversation(record), mtimeMs: mtimeMs ?? 0 });
  }
}

async function scanDiskBackedConversations({
  lsAddress,
  csrfToken,
  limit,
  signal,
  hardDeadline,
  startTime,
  effectiveBudgetMs,
  discovery,
  state,
  waitForIdle,
  concurrency,
  seedIds,
  foregroundCapMs = FOREGROUND_DISCOVERY_CAP_MS,
}) {
  const workerCount = Math.max(1, Math.min(8, Math.trunc(concurrency || DEFAULT_DISK_SCAN_CONCURRENCY)));
  const softStopReserve = Math.min(SOFT_STOP_RESERVE_MS, Math.floor(effectiveBudgetMs * 0.25));
  const softStopAt = startTime + Math.max(1, effectiveBudgetMs - softStopReserve);
  const foregroundCapAt = Number.isFinite(foregroundCapMs) && foregroundCapMs > 0
    ? Math.min(softStopAt, startTime + foregroundCapMs)
    : softStopAt;
  const stopTarget = limit + 5;
  const SOFT_STOP_SENTINEL = Symbol('soft_stop');
  const awaitIdleUntilSoftStop = async (parentSignal, deadlineMs = softStopAt) => {
    if (!waitForIdle) return false;
    throwIfStopped(signal);
    throwIfStopped(parentSignal);
    const delayMs = deadlineMs - performance.now();
    if (delayMs <= 0) return true;
    const idleController = new AbortController();
    let softStopped = false;
    const onAbort = () => idleController.abort(parentSignal.reason);
    parentSignal?.addEventListener('abort', onAbort, { once: true });
    if (parentSignal?.aborted) onAbort();
    const timer = setTimeout(() => {
      softStopped = true;
      idleController.abort(SOFT_STOP_SENTINEL);
    }, Math.min(2_147_483_647, Math.max(1, Math.ceil(delayMs))));
    timer.unref?.();
    try {
      await waitForIdle(idleController.signal);
      return false;
    } catch (error) {
      throwIfStopped(signal);
      throwIfStopped(parentSignal);
      if (softStopped) return true;
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onAbort);
    }
  };

  const orderedSurfaces = [...discovery.surfaces];
  if (state?.boundConversationsDir) {
    const boundIdx = orderedSurfaces.findIndex(s => s.dir === state.boundConversationsDir);
    if (boundIdx > 0) {
      const [bound] = orderedSurfaces.splice(boundIdx, 1);
      orderedSurfaces.unshift(bound);
    }
  }

  let ownedSurface = null;
  const alreadyProbed = new Set();
  const roots = [];
  const seenRoots = new Set();
  let ownershipProbeCalls = 0;
  let ownershipTimedOut = false;
  let timeouts = 0;

  for (const surface of orderedSurfaces) {
    throwIfStopped(signal);
    if (state?.boundConversationsDir === surface.dir) {
      ownedSurface = surface;
      break;
    }
    const probeSlice = surface.candidates.slice(0, OWNERSHIP_PROBE_COUNT);
    const provisionalNotFound = [];
    const provisionalTimedOut = [];
    let surfaceTimedOut = false;
    let surfaceOwned = false;
    for (const candidate of probeSlice) {
      throwIfStopped(signal);
      if (await awaitIdleUntilSoftStop(signal, softStopAt)) {
        surfaceTimedOut = true;
        break;
      }
      throwIfStopped(signal);
      const remaining = Math.min(softStopAt - performance.now(), hardDeadline - performance.now(), remainingMs(signal));
      if (remaining <= 50) {
        surfaceTimedOut = true;
        break;
      }
      ownershipProbeCalls++;
      try {
        const record = await getAntigravityConversationRecord({
          lsAddress,
          csrfToken,
          conversationId: candidate.id,
          signal,
          timeoutMs: Math.min(PER_ID_TIMEOUT_MS, remaining),
          allowArchived: true,
          expectNotFound: true,
        });
        surfaceOwned = true;
        alreadyProbed.add(candidate.id);
        applyScannedRecord({ record, mtimeMs: candidate.mtimeMs, state, roots, seenRoots, now: performance.now() });
        break;
      } catch (error) {
        throwIfStopped(signal);
        if (isFatalLsError(error)) {
          state?.clearSnapshot();
          throw error;
        }
        if (error?.reason === 'target_unavailable') {
          if (error.archived === true) {
            surfaceOwned = true;
            alreadyProbed.add(candidate.id);
            forgetRoot(state, candidate.id);
            recordNegativeCache(state?.archivedCache, candidate.id, candidate.mtimeMs, performance.now());
            break;
          }
          if (error.notFound === true) {
            provisionalNotFound.push(candidate);
            continue;
          }
        }
        if (error?.reason === 'route_unverified') {
          surfaceTimedOut = true;
          provisionalTimedOut.push(candidate);
          continue;
        }
        throw error;
      }
    }
    if (surfaceOwned) {
      ownedSurface = surface;
      if (state) state.boundConversationsDir = surface.dir;
      const now = performance.now();
      for (const nf of provisionalNotFound) {
        alreadyProbed.add(nf.id);
        forgetRoot(state, nf.id);
        recordNegativeCache(state?.notFoundCache, nf.id, nf.mtimeMs, now);
      }
      for (const timed of provisionalTimedOut) {
        timeouts++;
        alreadyProbed.add(timed.id);
        if (!state?.knownRootIds.has(timed.id)) {
          recordNegativeCache(state?.timeoutBackoffCache, timed.id, timed.mtimeMs, now, MAX_TIMEOUT_BACKOFF);
        }
      }
      break;
    }
    if (surfaceTimedOut) {
      ownershipTimedOut = true;
    } else if (state?.boundConversationsDir === surface.dir) {
      state.boundConversationsDir = null;
    }
  }

  if (!ownedSurface) {
    if (ownershipTimedOut) {
      const stale = state?.snapshotIfFresh(SNAPSHOT_TTL_MS);
      if (stale) {
        return {
          owned: true,
          metrics: { scanned: ownershipProbeCalls, skipped: 0, cacheHit: true, partial: true },
          result: { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
        };
      }
      throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
    }
    return { owned: false, metrics: { scanned: ownershipProbeCalls, skipped: 0, cacheHit: false, partial: false } };
  }

  const now = performance.now();
  const queue = [];
  const queuedIds = new Set(alreadyProbed);
  const diskById = new Map(ownedSurface.candidates.map(item => [item.id, item.mtimeMs]));
  const remainingProbeCap = Math.max(0, MAX_DISK_PROBE_IDS - ownershipProbeCalls);

  // 1. Re-query the newest known roots FIRST (up to stopTarget) so bursts of new subagent files
  //    never drop active roots, while keeping older known roots behind mustCheckCount so stopTarget
  //    and foregroundCapAt still cap foreground RPC volume.
  let olderKnownEntries = [];
  if (state?.knownRootIds?.size > 0) {
    const knownEntries = [...state.knownRootIds]
      .reverse()
      .map((id, recency) => ({ id, mtimeMs: diskById.get(id), recency }))
      .sort((left, right) => {
        const leftHas = typeof left.mtimeMs === 'number';
        const rightHas = typeof right.mtimeMs === 'number';
        if (leftHas && rightHas && right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
        if (leftHas !== rightHas) return leftHas ? -1 : 1;
        return left.recency - right.recency;
      })
      .filter(entry => !queuedIds.has(entry.id) && !state.subagentIds.has(entry.id));
    const headKnownCount = Math.min(knownEntries.length, stopTarget);
    for (let i = 0; i < headKnownCount && queue.length < remainingProbeCap; i++) {
      const entry = knownEntries[i];
      queuedIds.add(entry.id);
      queue.push({ id: entry.id, mtimeMs: entry.mtimeMs, priority: 'known', isKnown: true, uncached: false });
    }
    olderKnownEntries = knownEntries.slice(headKnownCount);
  }

  // 2. Prioritize recent active caller-hook conversation IDs present on this surface (always live-verified).
  if (seedIds) {
    for (const rawSeed of seedIds) {
      if (queue.length >= remainingProbeCap) break;
      if (typeof rawSeed !== 'string') continue;
      const id = rawSeed.toLowerCase();
      if (queuedIds.has(id) || !diskById.has(id)) continue;
      const mtimeMs = diskById.get(id);
      if (state?.subagentIds.has(id)) continue;
      if (hasFreshNegativeCache(state?.archivedCache, id, mtimeMs, now)) continue;
      if (hasFreshNegativeCache(state?.notFoundCache, id, mtimeMs, now)) continue;
      if (hasFreshNegativeCache(state?.timeoutBackoffCache, id, mtimeMs, now, TIMEOUT_BACKOFF_TTL_MS)) continue;
      queuedIds.add(id);
      const isKnown = Boolean(state?.knownRootIds?.has(id));
      queue.push({ id, mtimeMs, priority: 'seed', isKnown, uncached: !isKnown });
    }
  }

  const olderKnownSet = new Set(olderKnownEntries.map(entry => entry.id));
  let cacheSkipped = ownedSurface.skippedCount ?? 0;
  let backedOffCount = 0;
  let olderRootSkippedCount = 0;
  const uncachedDisk = [];
  for (const candidate of ownedSurface.candidates) {
    if (queuedIds.has(candidate.id) || olderKnownSet.has(candidate.id)) continue;
    if (state?.subagentIds.has(candidate.id)) { cacheSkipped++; continue; }
    if (hasFreshNegativeCache(state?.archivedCache, candidate.id, candidate.mtimeMs, now)) { cacheSkipped++; continue; }
    if (hasFreshNegativeCache(state?.notFoundCache, candidate.id, candidate.mtimeMs, now)) { cacheSkipped++; continue; }
    if (hasFreshNegativeCache(state?.timeoutBackoffCache, candidate.id, candidate.mtimeMs, now, TIMEOUT_BACKOFF_TTL_MS)) {
      backedOffCount++;
      continue;
    }
    if (state?.knownRootIds?.size >= stopTarget && hasFreshOlderRootCache(state?.olderRootCache, candidate.id, candidate.mtimeMs)) {
      cacheSkipped++;
      olderRootSkippedCount++;
      continue;
    }
    uncachedDisk.push(candidate);
  }

  // 3. Always probe a small newest-first slice so brand-new roots are not hidden by known roots,
  //    then queue any remaining older known roots and uncached disk candidates behind mustCheckCount.
  const freshHeadCount = Math.min(FRESH_NEW_ROOT_PROBE, uncachedDisk.length);
  let addedUncachedCount = 0;
  for (let i = 0; i < freshHeadCount && queue.length < remainingProbeCap; i++) {
    const candidate = uncachedDisk[i];
    if (queuedIds.has(candidate.id)) continue;
    queuedIds.add(candidate.id);
    queue.push({ ...candidate, priority: 'fresh', isKnown: false, uncached: true });
    addedUncachedCount++;
  }
  const mustCheckCount = queue.length;
  let unqueuedKnownCount = 0;
  for (const entry of olderKnownEntries) {
    if (queuedIds.has(entry.id)) continue;
    if (queue.length >= remainingProbeCap) {
      unqueuedKnownCount++;
      continue;
    }
    queuedIds.add(entry.id);
    queue.push({ id: entry.id, mtimeMs: entry.mtimeMs, priority: 'scan', isKnown: true, uncached: false });
  }
  for (let i = freshHeadCount; i < uncachedDisk.length && queue.length < remainingProbeCap; i++) {
    const candidate = uncachedDisk[i];
    if (queuedIds.has(candidate.id)) continue;
    queuedIds.add(candidate.id);
    queue.push({ ...candidate, priority: 'scan', isKnown: false, uncached: true });
    addedUncachedCount++;
  }

  let nextIndex = 0;
  let scannedCount = ownershipProbeCalls;
  let skippedCount = cacheSkipped;
  let fatalError = null;
  let hitTimeLimit = false;
  const poolController = new AbortController();
  const onParentAbort = () => poolController.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  if (signal?.aborted) onParentAbort();

  async function worker() {
    while (!fatalError && !poolController.signal.aborted) {
      if (nextIndex >= mustCheckCount && roots.length >= stopTarget) break;
      if (nextIndex >= queue.length) break;
      const nowLoop = performance.now();
      if (nowLoop >= softStopAt) {
        hitTimeLimit = true;
        break;
      }
      if (queue[nextIndex]?.priority === 'scan' && roots.length > 0 && nowLoop >= foregroundCapAt) {
        hitTimeLimit = true;
        break;
      }
      if (waitForIdle) {
        const idleDeadline = queue[nextIndex]?.priority === 'scan' && roots.length > 0
          ? foregroundCapAt
          : softStopAt;
        try {
          if (await awaitIdleUntilSoftStop(poolController.signal, idleDeadline)) {
            hitTimeLimit = true;
            break;
          }
        } catch (error) {
          if (signal?.aborted || poolController.signal.aborted) break;
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
      }
      if (fatalError || poolController.signal.aborted) break;
      if (nextIndex >= mustCheckCount && roots.length >= stopTarget) break;
      if (nextIndex >= queue.length) break;
      const nowBeforeRpc = performance.now();
      if (nowBeforeRpc >= softStopAt) {
        hitTimeLimit = true;
        break;
      }
      if (queue[nextIndex]?.priority === 'scan' && roots.length > 0 && nowBeforeRpc >= foregroundCapAt) {
        hitTimeLimit = true;
        break;
      }
      const remaining = Math.min(softStopAt - nowBeforeRpc, hardDeadline - nowBeforeRpc, remainingMs(signal));
      if (remaining <= 50) {
        hitTimeLimit = true;
        break;
      }
      const item = queue[nextIndex++];
      if (!item) break;
      scannedCount++;
      try {
        const record = await getAntigravityConversationRecord({
          lsAddress,
          csrfToken,
          conversationId: item.id,
          signal: poolController.signal,
          timeoutMs: Math.min(PER_ID_TIMEOUT_MS, remaining),
          allowArchived: true,
          expectNotFound: true,
        });
        if (record.isSubagent || record.archived) skippedCount++;
        applyScannedRecord({ record, mtimeMs: item.mtimeMs, state, roots, seenRoots, now: performance.now() });
      } catch (error) {
        if (signal?.aborted) break;
        if (poolController.signal.aborted && fatalError) break;
        if (isFatalLsError(error)) {
          state?.clearSnapshot();
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
        if (error?.reason === 'target_unavailable') {
          skippedCount++;
          forgetRoot(state, item.id);
          state?.timeoutBackoffCache?.delete(item.id);
          if (error.archived === true) {
            recordNegativeCache(state?.archivedCache, item.id, item.mtimeMs, performance.now());
          } else if (error.notFound === true) {
            recordNegativeCache(state?.notFoundCache, item.id, item.mtimeMs, performance.now());
          }
          continue;
        }
        if (error?.reason === 'route_unverified') {
          timeouts++;
          if (!item.isKnown && item.priority !== 'known' && typeof item.mtimeMs === 'number') {
            recordNegativeCache(state?.timeoutBackoffCache, item.id, item.mtimeMs, performance.now(), MAX_TIMEOUT_BACKOFF);
          }
          if (performance.now() >= softStopAt) {
            hitTimeLimit = true;
            break;
          }
          continue;
        }
        if (isCancelledError(error) || error?.code === 'BRIDGE_DEADLINE') {
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
      }
    }
  }

  try {
    const workers = [];
    const activeWorkers = Math.min(workerCount, Math.max(1, queue.length));
    if (queue.length > 0 && (mustCheckCount > 0 || roots.length < stopTarget)) {
      for (let i = 0; i < activeWorkers; i++) workers.push(worker());
      await Promise.all(workers);
    }
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
  }

  if (fatalError) throw fatalError;
  throwIfStopped(signal);

  const sorted = sortDiskScanRoots(roots);
  let hasRemainingUncachedInQueue = false;
  for (let i = nextIndex; i < queue.length; i++) {
    if (queue[i].uncached) {
      hasRemainingUncachedInQueue = true;
      break;
    }
  }
  const hasRecoverableOlderRoots = olderRootSkippedCount > 0 && (state?.knownRootIds?.size ?? 0) < stopTarget;
  const hasProbeableUncached = hasRemainingUncachedInQueue || uncachedDisk.length > addedUncachedCount || hasRecoverableOlderRoots;
  const hasUncheckedKnown = nextIndex < queue.length || unqueuedKnownCount > 0;
  const partial = sorted.length < stopTarget && (hitTimeLimit || timeouts > 0 || hasProbeableUncached || hasUncheckedKnown || backedOffCount > 0 || hasRecoverableOlderRoots);
  const freshSnap = state?.snapshotIfFresh(SNAPSHOT_TTL_MS);
  if (sorted.length === 0 && partial) {
    if (freshSnap) {
      return {
        owned: true,
        metrics: { scanned: scannedCount, skipped: skippedCount, cacheHit: true, partial: true, hasMoreUncached: hasProbeableUncached },
        result: { conversations: freshSnap.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
      };
    }
    if (hitTimeLimit || timeouts > 0) throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
  }

  const warnings = partial ? [ANTIGRAVITY_PARTIAL_LIST_WARNING] : [];
  const canReplacePartial = Boolean(freshSnap && state.lastSnapshot?.partial === true && sorted.length >= freshSnap.length);
  if (state && (!partial || !freshSnap || canReplacePartial)) {
    state.lastSnapshot = { conversations: sorted, capturedAt: performance.now(), partial };
  }
  return {
    owned: true,
    metrics: { scanned: scannedCount, skipped: skippedCount, cacheHit: cacheSkipped > 0, partial, hasMoreUncached: hasProbeableUncached },
    result: { conversations: sorted.slice(0, limit), warnings },
  };
}

export async function backfillAntigravityDiskIndex({
  lsAddress,
  csrfToken,
  listState,
  signal,
  waitForIdle,
  attemptedIds,
  maxProbes = 150,
  yieldMs = 40,
  maxConsecutiveTimeouts = BACKFILL_MAX_CONSECUTIVE_TIMEOUTS,
  scanChunkSize = ASYNC_SCAN_CHUNK_SIZE,
  platform = process.platform,
} = {}) {
  throwIfStopped(signal);
  const boundDir = listState?.boundConversationsDir;
  if (!boundDir) return { scanned: 0, remaining: 0, backedOff: false };
  if (listState.backfillBackedOffUntil > performance.now() && listState.timeoutBackoffCache?.size > 0) {
    return { scanned: 0, remaining: 0, backedOff: true };
  }
  listState.backfillBackedOffUntil = 0;
  const shouldSkipBeforeStat = id => {
    if (
      Boolean(attemptedIds?.has(id)) ||
      listState.subagentIds.has(id) ||
      listState.knownRootIds.has(id)
    ) {
      return true;
    }
    const now = performance.now();
    return (
      hasFreshCacheTime(listState.archivedCache, id, now, NEGATIVE_CACHE_TTL_MS) ||
      hasFreshCacheTime(listState.notFoundCache, id, now, NEGATIVE_CACHE_TTL_MS) ||
      hasFreshCacheTime(listState.timeoutBackoffCache, id, now, TIMEOUT_BACKOFF_TTL_MS)
    );
  };
  const { candidates } = await scanDirCandidateIdsAsync(boundDir, platform, {
    shouldSkipId: shouldSkipBeforeStat,
    signal,
    waitForIdle,
    chunkSize: scanChunkSize,
  });
  const now = performance.now();
  const uncached = [];
  for (const candidate of candidates) {
    if (attemptedIds?.has(candidate.id)) continue;
    if (listState.knownRootIds.has(candidate.id)) continue;
    if (listState.subagentIds.has(candidate.id)) continue;
    if (hasFreshNegativeCache(listState.archivedCache, candidate.id, candidate.mtimeMs, now)) continue;
    if (hasFreshNegativeCache(listState.notFoundCache, candidate.id, candidate.mtimeMs, now)) continue;
    if (hasFreshNegativeCache(listState.timeoutBackoffCache, candidate.id, candidate.mtimeMs, now, TIMEOUT_BACKOFF_TTL_MS)) continue;
    if (listState.knownRootIds.size >= MAX_KNOWN_ROOT_IDS && hasFreshOlderRootCache(listState.olderRootCache, candidate.id, candidate.mtimeMs)) continue;
    uncached.push(candidate);
  }
  if (uncached.length === 0) return { scanned: 0, remaining: 0, backedOff: false };

  const batchCap = Math.max(1, Math.trunc(maxProbes));
  const timeoutCap = Math.max(1, Math.trunc(maxConsecutiveTimeouts));
  const batch = uncached.slice(0, batchCap);
  const dummyRoots = [];
  const dummySeen = new Set();
  let scanned = 0;
  let consecutiveTimeouts = 0;
  for (let i = 0; i < batch.length; i++) {
    throwIfStopped(signal);
    if (waitForIdle) await waitForIdle(signal);
    throwIfStopped(signal);
    const item = batch[i];
    if (
      attemptedIds?.has(item.id) ||
      listState.knownRootIds.has(item.id) ||
      listState.subagentIds.has(item.id) ||
      (listState.knownRootIds.size >= MAX_KNOWN_ROOT_IDS && hasFreshOlderRootCache(listState.olderRootCache, item.id, item.mtimeMs))
    ) {
      continue;
    }
    attemptedIds?.add(item.id);
    scanned++;
    try {
      const record = await getAntigravityConversationRecord({
        lsAddress,
        csrfToken,
        conversationId: item.id,
        signal,
        timeoutMs: PER_ID_TIMEOUT_MS,
        allowArchived: true,
        expectNotFound: true,
      });
      consecutiveTimeouts = 0;
      applyScannedRecord({ record, mtimeMs: item.mtimeMs, state: listState, roots: dummyRoots, seenRoots: dummySeen, now: performance.now() });
    } catch (error) {
      throwIfStopped(signal);
      if (isFatalLsError(error)) {
        listState.clearSnapshot();
        throw error;
      }
      if (error?.reason === 'target_unavailable') {
        consecutiveTimeouts = 0;
        forgetRoot(listState, item.id);
        listState.timeoutBackoffCache?.delete(item.id);
        if (error.archived === true) {
          recordNegativeCache(listState.archivedCache, item.id, item.mtimeMs, performance.now());
        } else if (error.notFound === true) {
          recordNegativeCache(listState.notFoundCache, item.id, item.mtimeMs, performance.now());
        }
      } else if (error?.reason === 'route_unverified') {
        consecutiveTimeouts++;
        const nowTimeout = performance.now();
        recordNegativeCache(listState.timeoutBackoffCache, item.id, item.mtimeMs, nowTimeout, MAX_TIMEOUT_BACKOFF);
        if (consecutiveTimeouts >= timeoutCap) {
          listState.backfillBackedOffUntil = nowTimeout + TIMEOUT_BACKOFF_TTL_MS;
          return { scanned, remaining: 0, backedOff: true };
        }
      } else if (isCancelledError(error) || error?.code === 'BRIDGE_DEADLINE') {
        throw error;
      } else {
        consecutiveTimeouts = 0;
        recordNegativeCache(listState.timeoutBackoffCache, item.id, item.mtimeMs, performance.now(), MAX_TIMEOUT_BACKOFF);
      }
    }
    if (yieldMs > 0 && i + 1 < batch.length) {
      await delay(yieldMs, undefined, { signal });
    }
  }
  return { scanned, remaining: scanned > 0 ? Math.max(0, uncached.length - batch.length) : 0, backedOff: false };
}

export async function listAntigravityConversationsDirect({
  lsAddress,
  csrfToken,
  limit = 20,
  signal,
  timeoutMs,
  env,
  stateDir,
  listState,
  waitForIdle,
  concurrency = DEFAULT_DISK_SCAN_CONCURRENCY,
  foregroundCapMs = FOREGROUND_DISCOVERY_CAP_MS,
  scanChunkSize = ASYNC_SCAN_CHUNK_SIZE,
  onMetrics,
  platform = process.platform,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }

  const annotateListCounts = (result, metrics = {}) => {
    const { scanned = 0, skipped = 0, cacheHit = false, partial = false } = metrics;
    onMetrics?.(metrics);
    annotateDiag({
      counts: {
        returned: result.conversations?.length ?? 0,
        scanned,
        skipped,
        cache_hit: Boolean(cacheHit),
        partial: Boolean(partial),
      },
    });
    return result;
  };

  // Calls without env preserve pure ListConversations RPC behavior.
  if (!env) {
    const metrics = { scanned: 0, skipped: 0 };
    try {
      const result = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs, state: listState, metrics });
      if (listState) {
        listState.lastSnapshot = { conversations: result.conversations, capturedAt: performance.now() };
      }
      return annotateListCounts(result, { scanned: metrics.scanned, skipped: metrics.skipped, cacheHit: false, partial: false });
    } catch (error) {
      throwIfStopped(signal);
      if (isFatalLsError(error)) {
        listState?.clearSnapshot();
        throw error;
      }
      if (error?.reason === 'route_unverified') {
        const stale = listState?.snapshotIfFresh(SNAPSHOT_TTL_MS);
        if (stale) {
          return annotateListCounts(
            { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
            { scanned: metrics.scanned, skipped: metrics.skipped, cacheHit: true, partial: true },
          );
        }
      }
      throw error;
    }
  }

  const state = listState ?? createAntigravityListState();
  const startTime = performance.now();
  const effectiveBudgetMs = Math.max(1, Math.min(timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS, remainingMs(signal)));
  const hardDeadline = startTime + effectiveBudgetMs;
  const discoverySoftReserve = Math.min(SOFT_STOP_RESERVE_MS, Math.floor(effectiveBudgetMs * 0.25));
  const discoverySoftStopAt = startTime + Math.max(1, effectiveBudgetMs - discoverySoftReserve);
  const DISCOVERY_SOFT_STOP = Symbol('discovery_soft_stop');
  const runDiscoveryWithDeadline = async (fn, deadlineMs = discoverySoftStopAt) => {
    throwIfStopped(signal);
    const delayMs = deadlineMs - performance.now();
    if (delayMs <= 0) throw DISCOVERY_SOFT_STOP;
    const discController = new AbortController();
    let softStopped = false;
    const onParentAbort = () => discController.abort(signal.reason);
    signal?.addEventListener('abort', onParentAbort, { once: true });
    if (signal?.aborted) onParentAbort();
    const timer = setTimeout(() => {
      softStopped = true;
      discController.abort(DISCOVERY_SOFT_STOP);
    }, Math.min(2_147_483_647, Math.max(1, Math.ceil(delayMs))));
    timer.unref?.();
    try {
      return await fn(discController.signal);
    } catch (error) {
      throwIfStopped(signal);
      if (softStopped) throw DISCOVERY_SOFT_STOP;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  };
  const preferDisk = state.preferDiskIndexUntil > performance.now();
  const matchesLs = envMatchesTargetLs(env, lsAddress, platform);
  const discoveryEnv = matchesLs ? env : stripAppDataDir(env, platform);
  const rawAppData = matchesLs ? readEnvValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform) : '';
  const hasExplicitAppData = Boolean(rawAppData && isLocalAbsolutePath(rawAppData, platform));

  let discovery = null;
  let hasDiskCandidates = false;
  const shouldSkipKnownSubagent = id => state.subagentIds.has(id);
  const discoverForState = async discSignal => {
    if (state.boundConversationsDir) {
      if (await isSafeConversationsDirAsync(state.boundConversationsDir, platform)) {
        const { candidates, skippedCount } = await scanDirCandidateIdsAsync(state.boundConversationsDir, platform, {
          shouldSkipId: shouldSkipKnownSubagent,
          signal: discSignal,
          waitForIdle,
          chunkSize: scanChunkSize,
        });
        const surfaces = (candidates.length > 0 || skippedCount > 0)
          ? [{ dir: state.boundConversationsDir, candidates, ...(skippedCount > 0 ? { skippedCount } : {}) }]
          : [];
        return {
          explicitAppData: hasExplicitAppData,
          surfaces,
          candidates,
          ...(skippedCount > 0 ? { skippedCount } : {}),
        };
      }
      state.boundConversationsDir = null;
    }
    return discoverDiskCandidateIdsAsync({
      env: discoveryEnv,
      platform,
      shouldSkipId: shouldSkipKnownSubagent,
      signal: discSignal,
      waitForIdle,
      chunkSize: scanChunkSize,
    });
  };
  let cachedSeedIds = null;
  const getSeedIds = () => {
    if (cachedSeedIds === null) {
      cachedSeedIds = stateDir ? readRecentCallerConversationIds({ stateDir, platform }) : [];
    }
    return cachedSeedIds;
  };

  if (hasExplicitAppData || preferDisk || Boolean(state.boundConversationsDir)) {
    try {
      discovery = await runDiscoveryWithDeadline(discoverForState);
    } catch (error) {
      if (error === DISCOVERY_SOFT_STOP) {
        const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
        if (stale) {
          return annotateListCounts(
            { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
            { scanned: 0, skipped: 0, cacheHit: true, partial: true },
          );
        }
        throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
      }
      throw error;
    }
    hasDiskCandidates = discovery.surfaces.length > 0;
    const totalDiskCount = discovery.candidates.length + (discovery.skippedCount ?? 0);
    const boundSurface = state.boundConversationsDir
      ? discovery.surfaces.find(s => s.dir === state.boundConversationsDir)
      : null;
    const boundTotal = boundSurface ? boundSurface.candidates.length + (boundSurface.skippedCount ?? 0) : 0;
    const useRuleA = (discovery.explicitAppData && totalDiskCount > DISK_INDEX_THRESHOLD) ||
      (preferDisk && hasDiskCandidates) ||
      (boundTotal > DISK_INDEX_THRESHOLD);
    if (useRuleA) {
      const scanned = await scanDiskBackedConversations({
        lsAddress,
        csrfToken,
        limit,
        signal,
        hardDeadline,
        startTime,
        effectiveBudgetMs,
        discovery,
        state,
        waitForIdle,
        concurrency,
        seedIds: getSeedIds(),
        foregroundCapMs,
      });
      if (scanned.owned) return annotateListCounts(scanned.result, scanned.metrics);
      // Candidate directory is not owned by this LS; fall back to ListConversations.
      const remaining = Math.max(1, Math.min(hardDeadline - performance.now(), remainingMs(signal)));
      const fallbackMetrics = { scanned: scanned.metrics?.scanned ?? 0, skipped: scanned.metrics?.skipped ?? 0 };
      try {
        const fallback = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs: remaining, state, metrics: fallbackMetrics });
        state.preferDiskIndexUntil = 0;
        state.lastSnapshot = { conversations: fallback.conversations, capturedAt: performance.now() };
        return annotateListCounts(fallback, { scanned: fallbackMetrics.scanned, skipped: fallbackMetrics.skipped, cacheHit: false, partial: false });
      } catch (error) {
        throwIfStopped(signal);
        if (isFatalLsError(error)) {
          state.clearSnapshot();
          throw error;
        }
        if (error?.reason === 'route_unverified') {
          const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
          if (stale) {
            return annotateListCounts(
              { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
              { scanned: fallbackMetrics.scanned, skipped: fallbackMetrics.skipped, cacheHit: true, partial: true },
            );
          }
        }
        throw error;
      }
    }
  } else {
    try {
      hasDiskCandidates = await runDiscoveryWithDeadline(discSignal => hasAnyDiskCandidateAsync({
        env: discoveryEnv,
        platform,
        signal: discSignal,
        waitForIdle,
        chunkSize: scanChunkSize,
      }));
    } catch (error) {
      if (error === DISCOVERY_SOFT_STOP) {
        const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
        if (stale) {
          return annotateListCounts(
            { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
            { scanned: 0, skipped: 0, cacheHit: true, partial: true },
          );
        }
        throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
      }
      throw error;
    }
  }

  // Rule B: try ListConversations first; only fall back to disk-ID scan on route_unverified timeout.
  throwIfStopped(signal);
  const ruleBRemaining = Math.min(hardDeadline - performance.now(), remainingMs(signal));
  if (ruleBRemaining <= 50) {
    const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
    if (stale) {
      return annotateListCounts(
        { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
        { scanned: 0, skipped: 0, cacheHit: true, partial: true },
      );
    }
    throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
  }
  const probeTimeoutMs = hasDiskCandidates
    ? Math.max(1, Math.min(3_500, Math.floor(ruleBRemaining * 0.4)))
    : Math.max(1, ruleBRemaining);
  const rpcMetrics = { scanned: 0, skipped: 0 };
  try {
    const rpcResult = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs: probeTimeoutMs, state, metrics: rpcMetrics });
    state.lastSnapshot = { conversations: rpcResult.conversations, capturedAt: performance.now() };
    return annotateListCounts(rpcResult, { scanned: rpcMetrics.scanned, skipped: rpcMetrics.skipped, cacheHit: false, partial: false });
  } catch (error) {
    throwIfStopped(signal);
    if (isFatalLsError(error)) {
      state.clearSnapshot();
      throw error;
    }
    if (error?.reason === 'route_unverified') {
      if (hasDiskCandidates) {
        state.preferDiskIndexUntil = performance.now() + PREFER_DISK_TTL_MS;
        if (!discovery) {
          const fallbackNow = performance.now();
          const fallbackRemaining = Math.min(hardDeadline - fallbackNow, remainingMs(signal));
          if (fallbackRemaining > 100) {
            const fallbackReserve = Math.min(SOFT_STOP_RESERVE_MS, Math.floor(fallbackRemaining * 0.25));
            const fallbackDeadline = fallbackNow + Math.max(1, fallbackRemaining - fallbackReserve);
            try {
              discovery = await runDiscoveryWithDeadline(discoverForState, fallbackDeadline);
            } catch (discError) {
              if (discError !== DISCOVERY_SOFT_STOP) throw discError;
            }
          }
        }
        const scanStart = performance.now();
        const remaining = Math.min(hardDeadline - scanStart, remainingMs(signal));
        if (discovery && discovery.surfaces.length > 0 && remaining > 100) {
          const scanned = await scanDiskBackedConversations({
            lsAddress,
            csrfToken,
            limit,
            signal,
            hardDeadline,
            startTime: scanStart,
            effectiveBudgetMs: remaining,
            discovery,
            state,
            waitForIdle,
            concurrency,
            seedIds: getSeedIds(),
            foregroundCapMs,
          });
          if (scanned.owned) return annotateListCounts(scanned.result, scanned.metrics);
        }
      }
      const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
      if (stale) {
        return annotateListCounts(
          { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
          { scanned: rpcMetrics.scanned, skipped: rpcMetrics.skipped, cacheHit: true, partial: true },
        );
      }
    }
    throw error;
  }
}

export async function getAntigravityConversationRecord({
  lsAddress,
  csrfToken,
  conversationId,
  signal,
  timeoutMs,
  allowArchived = false,
  expectNotFound = false,
} = {}) {
  const validId = validateConversationId(conversationId);
  const parsed = await connectRpc({
    lsAddress,
    csrfToken,
    method: 'GetConversation',
    payload: { conversationId: validId },
    signal,
    timeoutMs,
    expectNotFound,
  });
  let candidate;
  if (Object.hasOwn(parsed, 'conversation') && parsed.conversation !== undefined) {
    if (!parsed.conversation || typeof parsed.conversation !== 'object' || Array.isArray(parsed.conversation)) {
      throw failure('Antigravity returned an unexpected conversation response shape.', 'protocol_incompatible');
    }
    candidate = parsed.conversation;
  } else {
    candidate = parsed;
  }
  const reportedId = candidate.conversationId ?? candidate.conversation_id ?? candidate.id;
  if (reportedId !== undefined && (typeof reportedId !== 'string' || reportedId !== validId)) {
    throw failure('Antigravity returned a conversation record that does not match the requested ID.', 'protocol_incompatible');
  }
  // A reused loopback port may serve a generic status or title. Without a conversation
  // envelope only a matching ID can establish the requested recipient.
  if (candidate === parsed && reportedId === undefined && Object.keys(candidate).length > 0) {
    throw failure('Antigravity returned an unrecognized GetConversation response.', 'protocol_incompatible');
  }
  const runState = candidate.state?.runState ?? candidate.runState ?? candidate.state?.status ?? candidate.status;
  const hasRunState = typeof runState === 'string' && runState.trim().length > 0;
  const hasTitleOrSummary = [
    candidate.annotations?.title,
    candidate.state?.summary,
    candidate.title,
    candidate.summary,
  ].some(value => typeof value === 'string' && value.trim().length > 0);
  const hasTimestamp = [
    candidate.state?.updateTime,
    candidate.state?.update_time,
    candidate.state?.updatedAt,
    candidate.state?.updated_at,
    candidate.updateTime,
    candidate.update_time,
    candidate.updatedAt,
    candidate.updated_at,
    candidate.metadata?.createTime,
    candidate.metadata?.create_time,
    candidate.createTime,
    candidate.createdAt,
    candidate.created_at,
    candidate.annotations?.updatedAt,
  ].some(value => (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value)));
  if (reportedId !== validId && !hasRunState && !hasTitleOrSummary && !hasTimestamp) {
    throw failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true });
  }
  const normalized = normalizeConversationRecord(candidate, validId);
  if (!normalized) {
    throw failure('The selected Antigravity conversation is unavailable.', 'target_unavailable', { notFound: true });
  }
  if (normalized.archived && !allowArchived) {
    throw failure('The selected Antigravity conversation is archived.', 'target_unavailable', {
      archived: true,
      ...(normalized.isSubagent ? { isSubagent: true } : {}),
    });
  }
  return normalized;
}

export async function getAntigravityConversationDirect({ lsAddress, csrfToken, conversationId, signal, timeoutMs } = {}) {
  const record = await getAntigravityConversationRecord({ lsAddress, csrfToken, conversationId, signal, timeoutMs });
  const { isSubagent, ...publicRecord } = record;
  return { ...publicRecord, archived: false, ...(isSubagent ? { isSubagent: true } : {}) };
}

async function probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs, listState }) {
  try {
    await getAntigravityConversationRecord({
      lsAddress,
      csrfToken,
      conversationId: NIL_UUID,
      signal,
      timeoutMs,
      allowArchived: true,
      expectNotFound: true,
    });
    return true;
  } catch (error) {
    throwIfStopped(signal);
    if (
      (error?.reason === 'target_unavailable' && (error.rpcCode === 'not_found' || error.archived === true)) ||
      (error?.reason === 'request_rejected' && error.rpcCode === 'invalid_argument')
    ) {
      return true;
    }
    if (error?.reason === 'target_unavailable' && error.notFound === true && error.rpcCode !== 'not_found') {
      listState?.clearSnapshot();
      throw failure('Antigravity Language Server returned an unexpected response to the GetConversation health probe.', 'protocol_incompatible');
    }
    if (isFatalLsError(error)) listState?.clearSnapshot();
    throw error;
  }
}

export async function probeAntigravityLsHealth({
  lsAddress,
  csrfToken,
  signal,
  timeoutMs = 3_000,
  listState,
} = {}) {
  throwIfStopped(signal);
  const start = performance.now();
  const budget = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));
  if (listState?.preferDiskIndexUntil > performance.now() || Boolean(listState?.boundConversationsDir)) {
    return probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs: budget, listState });
  }
  const listTimeout = Math.max(1, Math.min(Math.floor(budget * 0.6), budget));
  try {
    const parsed = await connectRpc({
      lsAddress,
      csrfToken,
      method: 'ListConversations',
      payload: { pageSize: 1, includeArchived: false },
      signal,
      timeoutMs: listTimeout,
    });
    listRecords(parsed);
    return true;
  } catch (error) {
    throwIfStopped(signal);
    if (isFatalLsError(error)) {
      listState?.clearSnapshot();
      throw error;
    }
    if (error?.reason === 'route_unverified') {
      if (listState) listState.preferDiskIndexUntil = performance.now() + PREFER_DISK_TTL_MS;
      const remaining = Math.min(budget - (performance.now() - start), remainingMs(signal));
      if (remaining > 10) {
        return probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs: remaining, listState });
      }
      throw error;
    }
    throw error;
  }
}

async function sendViaConnectRpc({
  host,
  port,
  token,
  validId,
  text,
  safeTitle,
  signal,
  timeoutMs = SEND_RPC_TIMEOUT_MS,
  diagComp = 'antigravity',
  targetRef,
  targetStatus,
}) {
  throwIfStopped(signal);
  beforeWrite(signal);
  const body = Buffer.from(JSON.stringify({
    recipient: validId,
    content: text,
    displayTitle: safeTitle,
  }), 'utf8');
  const rem = remainingMs(signal);
  if (rem <= 0) throwIfStopped(signal);
  const signalBinds = Number.isFinite(rem) && rem <= timeoutMs;
  const waitMs = Math.max(1, Math.min(timeoutMs, rem));
  const startedAt = performance.now();
  const statusNote = safeTargetStatusSuffix(targetStatus);

  return diagSpan({
    comp: diagComp,
    phase: 'ls_rpc',
    transport: 'direct',
    target_ref: targetRef,
    budget_ms: Math.round(waitMs),
  }, span => new Promise((resolve, reject) => {
    let settled = false;
    let wrote = false;
    let responseReceived = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      span.annotate({ wrote });
      if (error) {
        req.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };

    const req = http.request({
      agent: false,
      host,
      port,
      method: 'POST',
      path: '/exa.language_server_pb.LanguageServerService/SendAgentMessage',
      lookup: verifiedLoopbackLookup(),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': token,
        'x-antigravity-csrf-token': token,
        'Content-Length': body.length,
      },
    }, res => {
      if (res.socket?.remoteAddress && !isStrictLoopbackIp(res.socket.remoteAddress)) {
        span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
        const err = failure(
          `Antigravity Language Server connection for SendAgentMessage resolved to a non-loopback address${statusNote}.`,
          'route_unverified',
          { deliveryUnknown: wrote },
        );
        err.code = 'ANTIGRAVITY_NON_LOOPBACK';
        return finish(err);
      }
      responseReceived = true;
      const chunks = [];
      let totalBytes = 0;
      const statusCode = res.statusCode ?? 0;
      span.annotate({ http_status: statusCode });
      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          span.annotate({ detail: 'ls_invalid_json' });
          finish(failure(
            `Antigravity Language Server response for SendAgentMessage exceeded the size limit (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)})${statusNote}; delivery is unconfirmed.`,
            'delivery_unconfirmed',
            { deliveryUnknown: true },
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
          detail: wrote ? 'ls_dropped_after_write' : 'ls_connect_error',
        });
        finish(
          wrote
            ? failure(`Antigravity Language Server connection dropped after sending SendAgentMessage (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure(`Antigravity Language Server connection failed for SendAgentMessage (${meta})${statusNote}.`, 'route_unavailable', { deliveryUnknown: false }),
        );
      });
      res.on('close', () => {
        if (settled || res.complete) return;
        const meta = [statusCode ? `HTTP ${statusCode}` : '', formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
        span.annotate({ detail: wrote ? 'ls_dropped_after_write' : 'ls_connect_error' });
        finish(
          wrote
            ? failure(`Antigravity Language Server connection closed after sending SendAgentMessage (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure(`Antigravity Language Server connection closed before sending SendAgentMessage (${meta})${statusNote}.`, 'route_unavailable', { deliveryUnknown: false }),
        );
      });
      res.on('end', () => {
        if (settled) return;
        if (statusCode === 401 || statusCode === 403) {
          wrote = false;
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure(`Antigravity Language Server denied access for SendAgentMessage (HTTP ${statusCode})${statusNote}.`, 'access_denied', { deliveryUnknown: false }));
        }
        const isFallbackStatus = statusCode === 404 || statusCode === 405 || statusCode === 501;
        let textBody;
        try {
          textBody = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
        } catch {
          if (isFallbackStatus) {
            wrote = false;
            span.annotate({ ok: true, lvl: 'debug', detail: 'ls_send_fallback' });
            return finish(null, SEND_FALLBACK_SENTINEL);
          }
          if (statusCode === 400) {
            wrote = false;
            span.annotate({ detail: 'ls_invalid_json' });
            return finish(failure(`Antigravity Language Server rejected SendAgentMessage (HTTP 400)${statusNote}.`, 'request_rejected', { deliveryUnknown: false }));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned invalid UTF-8 for SendAgentMessage (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
        }
        let parsed;
        try {
          parsed = textBody.trim() ? JSON.parse(textBody) : {};
        } catch {
          if (isFallbackStatus) {
            wrote = false;
            span.annotate({ ok: true, lvl: 'debug', detail: 'ls_send_fallback' });
            return finish(null, SEND_FALLBACK_SENTINEL);
          }
          if (statusCode === 400) {
            wrote = false;
            span.annotate({ detail: 'ls_invalid_json' });
            return finish(failure(`Antigravity Language Server rejected SendAgentMessage (HTTP 400)${statusNote}.`, 'request_rejected', { deliveryUnknown: false }));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned invalid JSON for SendAgentMessage (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          if (isFallbackStatus) {
            wrote = false;
            span.annotate({ ok: true, lvl: 'debug', detail: 'ls_send_fallback' });
            return finish(null, SEND_FALLBACK_SENTINEL);
          }
          if (statusCode === 400) {
            wrote = false;
            span.annotate({ detail: 'ls_invalid_json' });
            return finish(failure(`Antigravity Language Server rejected SendAgentMessage (HTTP 400)${statusNote}.`, 'request_rejected', { deliveryUnknown: false }));
          }
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(`Antigravity Language Server returned an unexpected response shape for SendAgentMessage (HTTP ${statusCode}, ${formatElapsedSeconds(performance.now() - startedAt)})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
        }
        if (parsed.code === 'unimplemented') {
          wrote = false;
          span.annotate({ ok: true, lvl: 'debug', detail: 'ls_send_fallback' });
          return finish(null, SEND_FALLBACK_SENTINEL);
        }
        if (parsed.code === 'not_found') {
          wrote = false;
          span.annotate({ detail: 'ls_not_found' });
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { deliveryUnknown: false, notFound: true }));
        }
        if (parsed.code === 'unauthenticated' || parsed.code === 'permission_denied') {
          wrote = false;
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure(`Antigravity Language Server denied access for SendAgentMessage (HTTP ${statusCode})${statusNote}.`, 'access_denied', { deliveryUnknown: false }));
        }
        if (statusCode === 400 || parsed.code === 'invalid_argument' || parsed.code === 'failed_precondition') {
          wrote = false;
          span.annotate({ detail: 'ls_request_rejected' });
          const safeCode = CONNECT_ERROR_CODES.has(parsed.code) ? parsed.code : '';
          return finish(failure(`Antigravity Language Server rejected SendAgentMessage (HTTP ${statusCode}${safeCode ? `, ${safeCode}` : ''})${statusNote}.`, 'request_rejected', { deliveryUnknown: false }));
        }
        const hasRpcCode = typeof parsed.code === 'string' && parsed.code.length > 0;
        if (isFallbackStatus && !hasRpcCode) {
          wrote = false;
          span.annotate({ ok: true, lvl: 'debug', detail: 'ls_send_fallback' });
          return finish(null, SEND_FALLBACK_SENTINEL);
        }
        if (statusCode < 200 || statusCode >= 300 || hasRpcCode) {
          span.annotate({ detail: 'ls_http_error' });
          return finish(failure(
            `Antigravity Language Server returned HTTP ${statusCode} for SendAgentMessage after ${formatElapsedSeconds(performance.now() - startedAt)}${statusNote}; delivery is unconfirmed.`,
            'delivery_unconfirmed',
            { deliveryUnknown: true },
          ));
        }
        // The Connect success response may be empty. Any explicit confirmation must agree.
        const confirmed = Object.entries(parsed).every(([key, value]) => {
          if (key === 'recipientId' || key === 'conversationId') return value === validId;
          if (key === 'ok' || key === 'success') return value === true;
          return key === 'status' && value === 'submitted';
        });
        if (!confirmed) {
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure(
            `Antigravity Language Server returned an unexpected SendAgentMessage confirmation (HTTP ${statusCode})${statusNote}; delivery is unconfirmed.`,
            'delivery_unconfirmed',
            { deliveryUnknown: true },
          ));
        }
        span.annotate({ delivered: true });
        finish(null, { status: 'submitted', method: 'connect_rpc', recipientId: validId });
      });
    });

    const onAbort = () => {
      const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE';
      span.annotate({ detail: deadline ? 'ls_rpc_timeout' : 'ls_rpc_cancelled' });
      if (wrote) {
        const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
        finish(
          deadline
            ? failure(`The Antigravity SendAgentMessage request reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
            : failure(`The Antigravity SendAgentMessage request was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
        );
      } else {
        finish(stopError(signal));
      }
    };

    timer = signalBinds ? null : setTimeout(() => {
      const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
      if (signal?.aborted || remainingMs(signal) <= 0) {
        const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE' || remainingMs(signal) <= 0;
        span.annotate({ detail: deadline ? 'ls_rpc_timeout' : 'ls_rpc_cancelled' });
        if (wrote) {
          finish(
            deadline
              ? failure(`The Antigravity SendAgentMessage request reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
              : failure(`The Antigravity SendAgentMessage request was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
          );
        } else {
          let stopped;
          try { throwIfStopped(signal); } catch (err) { stopped = err; }
          finish(stopped ?? stopError(signal));
        }
        return;
      }
      span.annotate({ detail: 'ls_rpc_timeout' });
      if (wrote) {
        finish(failure(`Antigravity Language Server did not confirm SendAgentMessage within ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
      } else {
        finish(failure(`Antigravity Language Server did not answer SendAgentMessage within ${elapsedText}${statusNote}.`, 'route_unverified', { deliveryUnknown: false }));
      }
    }, Math.max(1, Math.ceil(timeoutMs)));
    timer?.unref?.();

    req.on('error', err => {
      if (settled) return;
      if (responseReceived && (err?.code === 'EPIPE' || err?.code === 'ECONNRESET')) return;
      if (signal?.aborted) return onAbort();
      if (err?.code === 'ANTIGRAVITY_NON_LOOPBACK') {
        span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
        return finish(err);
      }
      const errCode = safeErrCode(err);
      if (wrote) {
        const meta = [errCode, formatElapsedSeconds(performance.now() - startedAt)].filter(Boolean).join(', ');
        span.annotate({ ...(errCode ? { err_code: errCode } : {}), detail: 'ls_dropped_after_write' });
        return finish(failure(`Antigravity Language Server disconnected after sending SendAgentMessage (${meta})${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
      }
      span.annotate({ ...(errCode ? { err_code: errCode } : {}), detail: 'ls_connect_error' });
      finish(failure(`Antigravity Language Server is not reachable for SendAgentMessage${errCode ? ` (${errCode})` : ''}${statusNote}.`, 'route_unavailable', { deliveryUnknown: false }));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();

    const onSocket = socket => {
      const writeBody = () => {
        if (settled || responseReceived || socket.destroyed || socket.errored) return;
        if (!isStrictLoopbackIp(socket.remoteAddress)) {
          span.annotate({ err_code: 'ANTIGRAVITY_NON_LOOPBACK', detail: 'ls_non_loopback' });
          const err = failure(
            `Antigravity Language Server connection for SendAgentMessage resolved to a non-loopback address${statusNote}.`,
            'route_unverified',
            { deliveryUnknown: false },
          );
          err.code = 'ANTIGRAVITY_NON_LOOPBACK';
          return finish(err);
        }
        try {
          beforeWrite(signal);
        } catch (error) {
          return finish(error);
        }
        wrote = true;
        req.end(body);
      };
      if (socket.destroyed || socket.errored) return;
      if (socket.connecting === false) writeBody();
      else socket.once('connect', writeBody);
    };
    if (req.socket) onSocket(req.socket);
    else req.on('socket', onSocket);
  }));
}

export async function sendAntigravityMessageDirect({
  lsAddress,
  csrfToken,
  conversationId,
  title = 'Bridge message',
  text,
  binary,
  env = process.env,
  signal,
  execFileImpl = execFile,
  spawnImpl = spawn,
  cliTimeoutMs = SEND_RPC_TIMEOUT_MS,
  platform = process.platform,
  diagSpan: outerSpan,
  diagComp = 'antigravity',
  targetStatus,
} = {}) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug(process.env) || hasUnsafeNodeDebug(env, { platform })) {
    throw failure(
      `Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`,
      'access_denied',
      { deliveryUnknown: false },
    );
  }
  const parsedAddr = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const validId = validateConversationId(conversationId);
  validateAntigravityMessageArgs(text, { platform });
  if (text.startsWith('-')) {
    throw failure('Antigravity message payload cannot begin with a leading hyphen.', 'invalid_argument', { deliveryUnknown: false });
  }

  const safeTitle = sanitizeSingleLine(title, 120, 'Bridge message');
  const targetRef = hashRef('target', validId);
  const statusNote = safeTargetStatusSuffix(targetStatus);

  // Fast path: direct Connect HTTP+JSON SendAgentMessage (~20ms vs spawning 320 MiB agy.exe).
  // Only guaranteed pre-delivery unimplemented/404/405/501 responses fall back to the CLI sender.
  const directReceipt = await sendViaConnectRpc({
    host: parsedAddr.host,
    port: parsedAddr.port,
    token,
    validId,
    text,
    safeTitle,
    signal,
    diagComp,
    targetRef,
    targetStatus,
  });
  if (directReceipt !== SEND_FALLBACK_SENTINEL) {
    return directReceipt;
  }

  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = binary ?? resolveAntigravityExecutable({ env, platform });
  const cliKind = resolved && typeof resolved.command === 'string' &&
    pathMod.basename(resolved.command).toLowerCase().startsWith('agentapi')
    ? 'agentapi'
    : 'agy';

  const executeCli = span => {
    if (!resolved || typeof resolved.command !== 'string' || !resolved.command || !Array.isArray(resolved.prefixArgs)) {
      span.annotate({ wrote: false, detail: 'cli_spawn_error' });
      throw failure(`Antigravity executable (agy/agentapi) was not found${statusNote}.`, 'route_unavailable', { deliveryUnknown: false });
    }

    const argv = [...resolved.prefixArgs, 'send-message', `--title=${safeTitle}`, validId, text];
    validateAntigravityMessageArgs(text, { platform, command: resolved.command, args: argv });

    const childEnv = scrubChildEnv(env);
    childEnv.ANTIGRAVITY_LS_ADDRESS = parsedAddr.address;
    childEnv.ANTIGRAVITY_CSRF_TOKEN = token;

    beforeWrite(signal);
    const startedAt = performance.now();
    const effectiveCliTimeout = Number.isFinite(cliTimeoutMs) && cliTimeoutMs > 0
      ? Math.min(SEND_RPC_TIMEOUT_MS, cliTimeoutMs)
      : SEND_RPC_TIMEOUT_MS;
    const rem = remainingMs(signal);
    if (rem <= 0) throwIfStopped(signal);
    const signalBinds = Number.isFinite(rem) && rem <= effectiveCliTimeout;
    const waitMs = Math.max(1, Math.min(effectiveCliTimeout, rem));
    span.annotate({ budget_ms: Math.round(waitMs) });

    const annotateCliResult = ({ error, stdout = '', stderr = '', combined, wrote, detail, killedOverride }) => {
      const stdoutText = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : '';
      const stderrText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
      const stderrClass = classifyStderr(combined !== undefined ? combined : stderrText);
      const fields = {
        wrote,
        stdout_bytes: Buffer.byteLength(stdoutText, 'utf8'),
        stderr_bytes: Buffer.byteLength(stderrText, 'utf8'),
        stderr_class: stderrClass,
      };
      if (detail) fields.detail = detail;
      if (error) {
        if (typeof error.code === 'number' && Number.isSafeInteger(error.code)) {
          fields.exit_code = error.code;
        } else if (typeof error.code === 'string') {
          fields.err_code = error.code;
        }
        if (typeof error.signal === 'string') fields.signal = error.signal;
        if (killedOverride !== undefined) fields.killed = killedOverride;
        else if (typeof error.killed === 'boolean') fields.killed = error.killed;
      } else {
        fields.exit_code = 0;
        fields.killed = false;
      }
      span.annotate(fields);
      return {
        exitCode: typeof error?.code === 'number' && Number.isSafeInteger(error.code) ? error.code : null,
        errCode: safeErrCode(error),
        stderrClass,
      };
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let child;
      let cliTimer = null;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (cliTimer) {
          clearTimeout(cliTimer);
          cliTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value);
      };

      const onAbort = () => {
        terminateChild(child, { platform, spawnImpl });
        const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE';
        const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
        span.annotate({
          wrote: true,
          killed: true,
          detail: deadline ? 'cli_timeout' : 'cli_killed',
        });
        const err = deadline
          ? failure(`The Antigravity CLI send reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
          : failure(`The Antigravity CLI send was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' });
        finish(err);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      if (!signalBinds) {
        cliTimer = setTimeout(() => {
          if (settled) return;
          terminateChild(child, { platform, spawnImpl });
          const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
          if (signal?.aborted || remainingMs(signal) <= 0) {
            const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE' || remainingMs(signal) <= 0;
            span.annotate({
              wrote: true,
              killed: true,
              detail: deadline ? 'cli_timeout' : 'cli_killed',
            });
            finish(
              deadline
                ? failure(`The Antigravity CLI send reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
                : failure(`The Antigravity CLI send was cancelled after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
            );
            return;
          }
          span.annotate({
            wrote: true,
            killed: true,
            detail: 'cli_timeout',
          });
          finish(failure(
            `The Antigravity CLI send reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`,
            'delivery_unconfirmed',
            { deliveryUnknown: true },
          ));
        }, Math.max(1, Math.ceil(effectiveCliTimeout)));
        cliTimer.unref?.();
      }

      try {
        child = execFileImpl(
          resolved.command,
          argv,
          {
            shell: false,
            windowsHide: true,
            env: childEnv,
            maxBuffer: MAX_CLI_BUFFER_BYTES,
            encoding: 'utf8',
          },
          (error, stdout = '', stderr = '') => {
            if (settled) return;
            const elapsedText = formatElapsedSeconds(performance.now() - startedAt);
            if (error) {
              // Pre-spawn errors prove the process never ran.
              const preSpawn = classifySpawnError(error);
              if (preSpawn) {
                annotateCliResult({ error, stdout, stderr, wrote: false, detail: 'cli_spawn_error' });
                return finish(preSpawn);
              }
              if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
                terminateChild(child, { platform, spawnImpl });
                annotateCliResult({
                  error,
                  stdout,
                  stderr,
                  wrote: true,
                  killedOverride: true,
                  detail: 'cli_killed',
                });
                return finish(failure(
                  `Antigravity CLI send output exceeded the buffer limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`,
                  'delivery_unconfirmed',
                  { deliveryUnknown: true },
                ));
              }
              if (signal?.aborted || isCancelledError(error) || error.killed || error.signal) {
                const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE' || remainingMs(signal) <= 0 || error.code === 'BRIDGE_DEADLINE' || error.code === 'ETIMEDOUT';
                annotateCliResult({
                  error,
                  stdout,
                  stderr,
                  wrote: true,
                  killedOverride: Boolean(error.killed || error.signal || signal?.aborted),
                  detail: deadline ? 'cli_timeout' : 'cli_killed',
                });
                return finish(
                  deadline
                    ? failure(`The Antigravity CLI send reached its time limit after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
                    : failure(`The Antigravity CLI send was interrupted after ${elapsedText}${statusNote}; delivery is unconfirmed.`, 'delivery_unconfirmed', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
                );
              }
              // Non-zero exit: inspect JSON error or stderr for definite pre-delivery failure.
              let detail = '';
              const rpcCodes = [];
              try {
                const parsedErr = JSON.parse(String(stdout || '').trim() || '{}');
                for (const code of [parsedErr?.code, parsedErr?.error?.code]) {
                  if (typeof code === 'string' && code.trim()) rpcCodes.push(code.trim());
                }
                const parts = [];
                if (typeof parsedErr?.code === 'string') parts.push(parsedErr.code);
                if (typeof parsedErr?.error === 'string') parts.push(parsedErr.error);
                else {
                  if (typeof parsedErr?.error?.code === 'string') parts.push(parsedErr.error.code);
                  if (typeof parsedErr?.error?.message === 'string') parts.push(parsedErr.error.message);
                }
                if (typeof parsedErr?.message === 'string') parts.push(parsedErr.message);
                detail = parts.join('\n');
              } catch { /* ignore non-JSON stdout */ }
              const combined = `${detail}\n${String(stderr || '')}`;
              // Either stream can contain JSON followed by usage text. A receipt or
              // ambiguous RPC code rules out declaring the failure safe to retry.
              const streams = [stdout, stderr].join('\n');
              for (const match of streams.matchAll(/(?:"code"\s*:\s*"|\bcode\s*=\s*)([a-z_]+)/gi)) rpcCodes.push(match[1]);
              const uncertain = /"recipientId"\s*:/.test(streams) || rpcCodes.some(code =>
                !PRE_DELIVERY_AUTH_ERROR.test(code) && !PRE_DELIVERY_CLI_ERROR.test(code) &&
                !PRE_DELIVERY_CONNECT_ERROR.test(code));
              const rejection = uncertain ? '' : rpcCodes[0] ?? combined;
              const formatCliMeta = info => [
                info.exitCode !== null ? `exit_code=${info.exitCode}` : (info.errCode ? `err_code=${info.errCode}` : ''),
                `stderr_class=${info.stderrClass}`,
                elapsedText,
              ].filter(Boolean).join(', ');
              if (PRE_DELIVERY_AUTH_ERROR.test(rejection)) {
                const info = annotateCliResult({ error, stdout, stderr, combined, wrote: false, detail: 'cli_pre_delivery_reject' });
                return finish(failure(`Antigravity CLI rejected the send request (permission denied or unauthenticated; ${formatCliMeta(info)})${statusNote}.`, 'access_denied', { deliveryUnknown: false }));
              }
              if (PRE_DELIVERY_CONNECT_ERROR.test(rejection)) {
                const info = annotateCliResult({ error, stdout, stderr, combined, wrote: false, detail: 'cli_pre_delivery_reject' });
                return finish(failure(`Antigravity CLI could not connect to the Language Server (${formatCliMeta(info)})${statusNote}.`, 'route_unavailable', { deliveryUnknown: false }));
              }
              if (PRE_DELIVERY_CLI_ERROR.test(rejection)) {
                const info = annotateCliResult({ error, stdout, stderr, combined, wrote: false, detail: 'cli_pre_delivery_reject' });
                return finish(failure(`Antigravity CLI rejected the send request before delivery (${formatCliMeta(info)})${statusNote}.`, 'request_rejected', { deliveryUnknown: false }));
              }
              const info = annotateCliResult({ error, stdout, stderr, combined, wrote: true, detail: 'cli_nonzero_exit' });
              return finish(failure(`Antigravity CLI send exited without confirming delivery (${formatCliMeta(info)})${statusNote}.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
            }

            let parsed;
            try {
              parsed = JSON.parse(String(stdout || '').trim());
            } catch {
              annotateCliResult({ stdout, stderr, wrote: true, detail: 'cli_invalid_json' });
              return finish(failure(`Antigravity CLI did not return a valid delivery confirmation (${elapsedText})${statusNote}.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
            }
            if (parsed?.response?.sendMessage?.recipientId !== validId) {
              annotateCliResult({ stdout, stderr, wrote: true, detail: 'cli_recipient_mismatch' });
              return finish(failure(`Antigravity CLI did not confirm the intended recipient for the message (${elapsedText})${statusNote}.`, 'delivery_unconfirmed', { deliveryUnknown: true }));
            }
            annotateCliResult({ stdout, stderr, wrote: true });
            finish(null, { status: 'submitted', method: 'agentapi', recipientId: validId });
          },
        );
      } catch (spawnError) {
        const errCode = safeErrCode(spawnError);
        span.annotate({
          wrote: false,
          ...(errCode ? { err_code: errCode } : {}),
          detail: 'cli_spawn_error',
        });
        return finish(classifySpawnError(spawnError) ?? failure(`Antigravity send could not be started${errCode ? ` (${errCode})` : ''}.`, 'route_unavailable', { deliveryUnknown: false }));
      }
      if (!settled) {
        try {
          child?.stdin?.on?.('error', () => {});
          child?.stdin?.end?.();
        } catch { /* best-effort stdin close */ }
      }
    });
  };

  if (outerSpan) {
    outerSpan.annotate({ cli_kind: cliKind, target_ref: targetRef });
    return executeCli(outerSpan);
  }
  return diagSpan({
    comp: diagComp,
    phase: 'cli_exec',
    cli_kind: cliKind,
    target_ref: targetRef,
  }, executeCli);
}
