// Privacy-preserving structured diagnostic logging engine and flight recorder.
// Pure Node.js >= 20 ESM, zero external dependencies, lock-free O_APPEND rollover,
// strict allowlist sanitization (never logs message text, paths, credentials, or raw stderr).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hasUnsafeNodeDebug } from './node-debug.mjs';
import { REASONS, reasonOf } from './outcome.mjs';
import { resolveStateDirectory } from './state-directory.mjs';
import { defaultStateDir } from './store.mjs';

export const DIAGNOSTIC_SCHEMA_VERSION = 1;
export const DIAGNOSTIC_LOG_LEVELS = Object.freeze(['off', 'error', 'warn', 'info', 'debug']);
export const DEFAULT_MAX_SEGMENT_BYTES = 512 * 1024;
export const DEFAULT_MAX_SEGMENTS = 4;
export const DEFAULT_RETENTION_DAYS = 14;
export const MAX_LINE_BYTES = 1024;
export const MAX_WRITE_CHUNK_BYTES = 4096;
export const MAX_READ_SEGMENT_BYTES = 544 * 1024;
export const MAX_BUFFERED_SPANS = 32;
const SEGMENT_CACHE_TTL_MS = 2000;
const MAX_SEGMENT_INDEX = 99;
const MAX_CACHE_ENTRIES = 64;
const MAX_READ_SEGMENTS = 256;
const MS_PER_DAY = 86_400_000;

const LEVEL_RANK = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  off: 100,
});

export const ALLOWED_COMPONENTS = Object.freeze([
  'mcp', 'service', 'store', 'ag_host', 'ag_hook', 'claude', 'codex', 'antigravity', 'opencode', 'dsh',
]);
export const ALLOWED_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
export const ALLOWED_OPS = Object.freeze([
  'startup', 'shutdown', 'initialize', 'list_conversations', 'send', 'list_deliveries',
  'bridge_doctor', 'bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice',
  'claude_mod_inbox', 'host_start', 'host_stop', 'host_liveness', 'host_request', 'hook', 'rpc',
]);
export const ALLOWED_APPS = Object.freeze(['claude', 'codex', 'antigravity', 'opencode', 'dsh', 'unknown']);
export const ALLOWED_CLIENTS = Object.freeze([
  'claude-code', 'claude-desktop', 'claude-desktop-3p', 'cli', 'sdk-cli', 'claude-vscode',
  'codex-desktop', 'codex-terminal', 'antigravity', 'opencode', 'dsh', 'unknown',
]);
export const ALLOWED_TRANSPORTS = Object.freeze([
  'auto', 'desktop', 'terminal', 'ssh', 'daemon', 'queue', 'direct', 'host', 'http', 'native', 'claude_mod',
]);
export const ALLOWED_RETRIES = Object.freeze(['same_id', 'after_fix', 'new_id', 'inspect', 'no']);
export const ALLOWED_CLI_KINDS = Object.freeze(['agy', 'agentapi', 'codex', 'ssh', 'ps', 'powershell']);
export const ALLOWED_STDERR_CLASSES = Object.freeze([
  'empty', 'pre_delivery_reject', 'auth', 'not_found', 'host_key', 'missing_bin', 'timeout', 'other',
]);
const COUNT_INT_KEYS = Object.freeze([
  'returned', 'scanned', 'skipped', 'hosts', 'groups', 'live', 'contexts', 'gone', 'stalled',
  'unchecked', 'incompatible', 'waiters', 'warnings', 'issues', 'consecutive_failures', 'consecutive_timeouts',
]);
const COUNT_BOOL_KEYS = Object.freeze(['cache_hit', 'coalesced', 'partial']);
export const ALLOWED_COUNT_KEYS = Object.freeze([...COUNT_INT_KEYS, ...COUNT_BOOL_KEYS]);

const COMP_SET = new Set(ALLOWED_COMPONENTS);
const LVL_SET = new Set(ALLOWED_LEVELS);
const OP_SET = new Set(ALLOWED_OPS);
const APP_SET = new Set(ALLOWED_APPS);
const CLIENT_SET = new Set(ALLOWED_CLIENTS);
const TRANSPORT_SET = new Set(ALLOWED_TRANSPORTS);
const RETRY_SET = new Set(ALLOWED_RETRIES);
const CLI_KIND_SET = new Set(ALLOWED_CLI_KINDS);
const STDERR_CLASS_SET = new Set(ALLOWED_STDERR_CLASSES);
const COUNT_INT_SET = new Set(COUNT_INT_KEYS);
const COUNT_BOOL_SET = new Set(COUNT_BOOL_KEYS);

const LOG_CONFIG_RE = /^(off|error|warn|info|debug)(,stderr)?$/i;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const TRACE_RE = /^[0-9a-f]{16}$/;
const REF_RE = /^[0-9a-f]{12}$/;
const PHASE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const DETAIL_RE = /^[a-z][a-z0-9_]{1,47}$/;
const ERR_CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SIGNAL_RE = /^SIG[A-Z0-9]{1,12}$/;
const SEGMENT_FILE_RE = /^bridge-(\d{4})(\d{2})(\d{2})-(\d{2})\.jsonl$/;

const CONTEXT_INHERITED_KEYS = ['comp', 'op', 'app', 'from', 'client', 'transport', 'target_ref', 'msg_ref'];
const FINISH_META_KEYS = [
  'ok', 'lvl', 'reason', 'delivered', 'retry', 'detail', 'err_code', 'http_status',
  'rpc_code', 'exit_code', 'signal', 'killed', 'wrote', 'cli_kind', 'host_pid',
  'stdout_bytes', 'stderr_bytes', 'stderr_class', 'budget_ms', 'attempt',
];
const DOCTOR_STRIP_KEYS = new Set(['pid', 'host_pid', 'target_ref', 'msg_ref', 'v']);

const diagStorage = new AsyncLocalStorage();
const segmentCache = new Map();
const stderrStates = new WeakMap();

export function resetDiagnosticsCache() {
  segmentCache.clear();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeIntInRange(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function isValidIsoUtc(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_UTC_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function cacheKeyFor(realDiag) {
  return process.platform === 'win32' ? realDiag.toLowerCase() : realDiag;
}

function formatUtcDay(nowMs) {
  const d = new Date(nowMs);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function utcDayStartMs(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function segmentFileName(dayKey, index) {
  return `bridge-${dayKey}-${String(index).padStart(2, '0')}.jsonl`;
}

function parseSegmentName(name) {
  const m = SEGMENT_FILE_RE.exec(name);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const index = Number(m[4]);
  const dayUtcMs = Date.UTC(year, month - 1, day);
  const d = new Date(dayUtcMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { name, dayKey: `${m[1]}${m[2]}${m[3]}`, dayUtcMs, index };
}

function compareSegments(a, b) {
  if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
  return a.index - b.index;
}

function isUnsafeDebug(env) {
  try {
    return hasUnsafeNodeDebug(env);
  } catch {
    return true;
  }
}

function readEnvValue(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

/**
 * Parse MULTI_AGENT_BRIDGE_LOG matching `^(off|error|warn|info|debug)(,stderr)?$`.
 * Absent or invalid values default to `{ level: 'warn', stderr: false }`.
 */
export function parseLogConfig(env = process.env, { platform = process.platform } = {}) {
  try {
    const raw = readEnvValue(env, 'MULTI_AGENT_BRIDGE_LOG', platform);
    if (typeof raw !== 'string') return { level: 'warn', stderr: false };
    const m = LOG_CONFIG_RE.exec(raw.trim());
    if (!m) return { level: 'warn', stderr: false };
    return { level: m[1].toLowerCase(), stderr: Boolean(m[2]) };
  } catch {
    return { level: 'warn', stderr: false };
  }
}

/**
 * Deterministic privacy-preserving 12-hex correlation ref.
 * Returns `undefined` for empty or non-string inputs.
 */
export function hashRef(kind, value) {
  if (typeof kind !== 'string' || !kind.trim() || typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  return createHash('sha256').update(`${kind}:${value}`).digest('hex').slice(0, 12);
}

const STDERR_HOST_KEY_RE = /host key verification failed|remote host identification has changed|offending .* key|known_hosts/i;
const STDERR_MISSING_BIN_RE = /(?:command not found|not recognized as an internal or external command|is not recognized as the name of a cmdlet|\b(?:codex|agy|agentapi|ssh|opencode|powershell)\b[^\n]{0,40}\bnot found\b|\benoent\b)/i;
const STDERR_AUTH_RE = /\b(?:permission[_ ]denied|unauthenticated|unauthorized|authentication failed|access[_ ]denied|invalid[_ ]token|invalid[_ ]credentials|forbidden|401|403)\b/i;
const STDERR_TIMEOUT_RE = /\b(?:timed? ?out|etimedout|deadline exceeded|operation timed out|connection timed out)\b/i;
const STDERR_NOT_FOUND_RE = /\b(?:not[_ ]found|no such (?:conversation|session|thread|target)|404)\b/i;
const STDERR_PRE_DELIVERY_RE = /(?:\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]argument|unknown flag|flag provided but not defined|required argument|requires at least|accepts \d+ arg|bad flag|unknown command|missing required)\b|\busage:)/i;

/**
 * Classify raw stderr into a closed enum. Never returns or echoes raw stderr text.
 */
export function classifyStderr(stderr) {
  if (stderr === null || stderr === undefined) return 'empty';
  let text;
  if (typeof stderr === 'string') text = stderr;
  else if (Buffer.isBuffer(stderr)) text = stderr.toString('utf8');
  else return 'empty';
  const trimmed = text.trim();
  if (!trimmed) return 'empty';
  const sample = trimmed.length > 8192
    ? `${trimmed.slice(0, 4096)}\n${trimmed.slice(-4096)}`
    : trimmed;
  if (STDERR_HOST_KEY_RE.test(sample)) return 'host_key';
  if (STDERR_MISSING_BIN_RE.test(sample)) return 'missing_bin';
  if (STDERR_AUTH_RE.test(sample)) return 'auth';
  if (STDERR_TIMEOUT_RE.test(sample)) return 'timeout';
  if (STDERR_NOT_FOUND_RE.test(sample)) return 'not_found';
  if (STDERR_PRE_DELIVERY_RE.test(sample)) return 'pre_delivery_reject';
  return 'other';
}

function sanitizeCounts(rawCounts) {
  if (!isPlainObject(rawCounts)) return undefined;
  const clean = {};
  let count = 0;
  for (const key of Object.keys(rawCounts)) {
    if (COUNT_INT_SET.has(key)) {
      const val = rawCounts[key];
      if (isSafeIntInRange(val, 0, Number.MAX_SAFE_INTEGER)) {
        clean[key] = normalizeZero(val);
        count++;
      }
    } else if (COUNT_BOOL_SET.has(key)) {
      const val = rawCounts[key];
      if (typeof val === 'boolean') {
        clean[key] = val;
        count++;
      }
    }
  }
  return count > 0 ? clean : undefined;
}

/**
 * Privacy-by-construction allowlist sanitizer.
 * Drops all unknown keys, validates every allowed field, and enforces <= 1024 UTF-8 bytes per line.
 */
export function sanitizeEvent(raw) {
  if (!isPlainObject(raw)) return null;
  try {
    const out = {
      v: DIAGNOSTIC_SCHEMA_VERSION,
      ts: isValidIsoUtc(raw.ts) ? raw.ts : new Date().toISOString(),
    };

    if (raw.pid === undefined) {
      out.pid = process.pid;
    } else if (isSafeIntInRange(raw.pid, 1, Number.MAX_SAFE_INTEGER)) {
      out.pid = raw.pid;
    }

    if (typeof raw.comp === 'string' && COMP_SET.has(raw.comp)) out.comp = raw.comp;
    if (typeof raw.lvl === 'string' && LVL_SET.has(raw.lvl)) out.lvl = raw.lvl;
    if (typeof raw.trace === 'string' && TRACE_RE.test(raw.trace)) out.trace = raw.trace;
    if (typeof raw.op === 'string' && OP_SET.has(raw.op)) out.op = raw.op;
    if (typeof raw.phase === 'string' && PHASE_RE.test(raw.phase)) out.phase = raw.phase;
    if (typeof raw.app === 'string' && APP_SET.has(raw.app)) out.app = raw.app;
    if (typeof raw.from === 'string' && APP_SET.has(raw.from)) out.from = raw.from;
    if (typeof raw.client === 'string' && CLIENT_SET.has(raw.client)) out.client = raw.client;
    if (typeof raw.transport === 'string' && TRANSPORT_SET.has(raw.transport)) out.transport = raw.transport;
    if (typeof raw.ok === 'boolean') out.ok = raw.ok;
    if (isSafeIntInRange(raw.ms, 0, 3_600_000)) out.ms = normalizeZero(raw.ms);
    if (isSafeIntInRange(raw.budget_ms, 0, 3_600_000)) out.budget_ms = normalizeZero(raw.budget_ms);
    if (isSafeIntInRange(raw.attempt, 1, 10)) out.attempt = raw.attempt;
    if (typeof raw.reason === 'string' && Object.hasOwn(REASONS, raw.reason)) out.reason = raw.reason;
    if (raw.delivered === true || raw.delivered === false || raw.delivered === 'unknown') out.delivered = raw.delivered;
    if (typeof raw.retry === 'string' && RETRY_SET.has(raw.retry)) out.retry = raw.retry;
    if (typeof raw.detail === 'string' && DETAIL_RE.test(raw.detail)) out.detail = raw.detail;
    if (typeof raw.err_code === 'string' && ERR_CODE_RE.test(raw.err_code)) out.err_code = raw.err_code;
    if (isSafeIntInRange(raw.http_status, 0, 599)) out.http_status = normalizeZero(raw.http_status);
    if (isSafeIntInRange(raw.rpc_code, -99999, 99999)) out.rpc_code = normalizeZero(raw.rpc_code);
    if (isSafeIntInRange(raw.exit_code, -2147483648, 2147483647)) out.exit_code = normalizeZero(raw.exit_code);
    if (typeof raw.signal === 'string' && SIGNAL_RE.test(raw.signal)) out.signal = raw.signal;
    if (typeof raw.killed === 'boolean') out.killed = raw.killed;
    if (typeof raw.wrote === 'boolean') out.wrote = raw.wrote;
    if (typeof raw.cli_kind === 'string' && CLI_KIND_SET.has(raw.cli_kind)) out.cli_kind = raw.cli_kind;
    if (isSafeIntInRange(raw.host_pid, 1, Number.MAX_SAFE_INTEGER)) out.host_pid = raw.host_pid;
    if (isSafeIntInRange(raw.stdout_bytes, 0, Number.MAX_SAFE_INTEGER)) out.stdout_bytes = normalizeZero(raw.stdout_bytes);
    if (isSafeIntInRange(raw.stderr_bytes, 0, Number.MAX_SAFE_INTEGER)) out.stderr_bytes = normalizeZero(raw.stderr_bytes);
    if (typeof raw.stderr_class === 'string' && STDERR_CLASS_SET.has(raw.stderr_class)) out.stderr_class = raw.stderr_class;
    if (typeof raw.target_ref === 'string' && REF_RE.test(raw.target_ref)) out.target_ref = raw.target_ref;
    if (typeof raw.msg_ref === 'string' && REF_RE.test(raw.msg_ref)) out.msg_ref = raw.msg_ref;

    const counts = sanitizeCounts(raw.counts);
    if (counts) out.counts = counts;

    // Enforce <= 1024 UTF-8 bytes including trailing newline.
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
      if (out.counts) {
        const keys = Object.keys(out.counts);
        while (keys.length > 0 && Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
          const dropKey = keys.pop();
          delete out.counts[dropKey];
        }
        if (keys.length === 0) delete out.counts;
      }
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
        return null;
      }
    }

    return out;
  } catch {
    return null;
  }
}

// EPIPE-safe stderr writer: attaches error listener before write, defers detach via setImmediate.
function writeStderrSafe(stderr, text) {
  if (!stderr || stderr.destroyed || stderr.writableEnded || stderr.writableNeedDrain || typeof stderr.write !== 'function') return;
  let state = stderrStates.get(stderr);
  if (!state) {
    state = {
      pending: 0,
      attached: false,
      detachTimer: null,
      onError: () => {},
    };
    stderrStates.set(stderr, state);
  }
  if (state.detachTimer) {
    clearImmediate(state.detachTimer);
    state.detachTimer = null;
  }
  if (!state.attached) {
    stderr.on?.('error', state.onError);
    state.attached = true;
  }
  state.pending++;
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    state.pending--;
    if (state.pending === 0 && !state.detachTimer) {
      // Node Writable emits 'error' on process.nextTick after invoking the write callback;
      // deferring detachment to setImmediate guarantees async EPIPE never escapes.
      state.detachTimer = setImmediate(() => {
        state.detachTimer = null;
        if (state.pending === 0 && state.attached) {
          stderr.off?.('error', state.onError);
          state.attached = false;
        }
      });
      state.detachTimer.unref?.();
    }
  };
  try {
    stderr.write(text, done);
  } catch {
    done();
  }
}

function resolveExistingStateRoot(stateDir, env) {
  let candidate = stateDir;
  if (!candidate) {
    candidate = defaultStateDir({ env: env ?? process.env });
  }
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const resolved = resolveStateDirectory(candidate);
  let rootStat;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  return fs.realpathSync.native(resolved);
}

function verifyDiagnosticsDir(realRoot, diagDir) {
  const diagStat = fs.lstatSync(diagDir);
  if (!diagStat.isDirectory() || diagStat.isSymbolicLink()) return null;
  const realDiag = fs.realpathSync.native(diagDir);
  if (!samePath(path.dirname(realDiag), realRoot) || !samePath(path.basename(realDiag), 'diagnostics')) {
    return null;
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (diagStat.uid !== process.getuid() || (diagStat.mode & 0o077) !== 0) return null;
  }
  return realDiag;
}

function ensureDiagnosticsDir(stateDir, env) {
  const realRoot = resolveExistingStateRoot(stateDir, env);
  if (!realRoot) return null;
  const diagDir = path.join(realRoot, 'diagnostics');
  let exists = false;
  try {
    fs.lstatSync(diagDir);
    exists = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') return null;
  }
  if (!exists) {
    try {
      // Non-recursive mkdir: NEVER creates stateDir if stateDir is absent or disappears.
      fs.mkdirSync(diagDir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') return null;
    }
  }
  try {
    return verifyDiagnosticsDir(realRoot, diagDir);
  } catch {
    return null;
  }
}

function openExistingDiagnosticsDir(stateDir, env) {
  const realRoot = resolveExistingStateRoot(stateDir, env);
  if (!realRoot) return null;
  const diagDir = path.join(realRoot, 'diagnostics');
  try {
    return verifyDiagnosticsDir(realRoot, diagDir);
  } catch {
    return null;
  }
}

function listSegmentsInDir(realDiag) {
  const entries = fs.readdirSync(realDiag);
  const segments = [];
  for (const name of entries) {
    const parsed = parseSegmentName(name);
    if (parsed) segments.push(parsed);
  }
  segments.sort(compareSegments);
  return segments;
}

function setSegmentCacheEntry(key, value) {
  if (!segmentCache.has(key) && segmentCache.size >= MAX_CACHE_ENTRIES) {
    segmentCache.delete(segmentCache.keys().next().value);
  }
  segmentCache.set(key, value);
}

function pruneSegments(realDiag, nowMs, maxSegments, retentionDays, activeName) {
  try {
    const segments = listSegmentsInDir(realDiag);
    const todayUtcMs = utcDayStartMs(nowMs);
    const cutoffUtcMs = todayUtcMs - retentionDays * MS_PER_DAY;
    const futureCutoffUtcMs = todayUtcMs + MS_PER_DAY;
    const kept = [];
    for (const seg of segments) {
      if (seg.name !== activeName && (seg.dayUtcMs < cutoffUtcMs || seg.dayUtcMs > futureCutoffUtcMs)) {
        try {
          fs.unlinkSync(path.join(realDiag, seg.name));
        } catch {
          // Best-effort unlink: ignore ENOENT, EBUSY, EPERM, etc.
        }
      } else {
        kept.push(seg);
      }
    }
    const excess = kept.length - maxSegments;
    if (excess > 0) {
      const toPrune = kept.slice(0, excess).filter(seg => seg.name !== activeName);
      if (toPrune.length < excess) {
        // Skipping activeName in the oldest slice preserves the newest maxSegments same-day window
        // during a lagging-writer race (R9 C8-P2-5), while filling any remaining shortfall from
        // future-dated (+1d tolerance) segments so a UTC midnight clock rollback cannot leave
        // maxSegments + 1 segments on disk (R12 C8-P2-4).
        const futureExtra = kept
          .slice(excess)
          .filter(seg => seg.name !== activeName && seg.dayUtcMs > todayUtcMs)
          .slice(0, excess - toPrune.length);
        toPrune.push(...futureExtra);
      }
      for (const seg of toPrune) {
        try {
          fs.unlinkSync(path.join(realDiag, seg.name));
        } catch {
          // Best-effort unlink: ignore ENOENT, EBUSY, EPERM, etc.
        }
      }
    }
  } catch {
    // Fail-open pruning.
  }
}

const isWindowsDeletePending = error => process.platform === 'win32' &&
  ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);

function verifySegmentBeforeOpen(filePath, create) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) return 'unsafe';
    if (st.nlink === 0) return 'missing';
    return 'ok';
  } catch (error) {
    if (error?.code === 'ENOENT') return create ? 'ok' : 'missing';
    if (!create && isWindowsDeletePending(error)) return 'missing';
    return 'unsafe';
  }
}

function classifyOpenSegmentStat(fdStat) {
  if (!fdStat.isFile() || fdStat.nlink > 1) return 'unsafe';
  if (fdStat.nlink === 0) return 'missing';
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (fdStat.uid !== process.getuid() || (fdStat.mode & 0o077) !== 0) return 'unsafe';
  }
  return 'ok';
}

function tryAppendBuffer(filePath, buf, { create, maxSegmentBytes }) {
  const precheck = verifySegmentBeforeOpen(filePath, create);
  if (precheck !== 'ok') return { status: precheck };
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
    (create ? fs.constants.O_CREAT : 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
  } catch (error) {
    if (!create && (error?.code === 'ENOENT' || isWindowsDeletePending(error))) return { status: 'missing' };
    return { status: 'error' };
  }
  try {
    const st = fs.fstatSync(fd);
    const statStatus = classifyOpenSegmentStat(st);
    if (statStatus !== 'ok') return { status: statStatus };
    if (st.size > 0 && st.size + buf.length > maxSegmentBytes) {
      return { status: 'full', size: st.size };
    }
    fs.writeSync(fd, buf, 0, buf.length);
    return { status: 'written', size: st.size + buf.length };
  } catch {
    return { status: 'error' };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function appendPayloadToFileSink(buf, {
  stateDir,
  env = process.env,
  maxSegmentBytes = DEFAULT_MAX_SEGMENT_BYTES,
  maxSegments = DEFAULT_MAX_SEGMENTS,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  monoNowMs = performance.now(),
}) {
  try {
    const segLimit = Number.isSafeInteger(maxSegmentBytes) && maxSegmentBytes > 0
      ? maxSegmentBytes
      : DEFAULT_MAX_SEGMENT_BYTES;
    const countLimit = Number.isSafeInteger(maxSegments) && maxSegments > 0
      ? maxSegments
      : DEFAULT_MAX_SEGMENTS;
    const retDays = Number.isSafeInteger(retentionDays) && retentionDays >= 0
      ? retentionDays
      : DEFAULT_RETENTION_DAYS;

    const realDiag = ensureDiagnosticsDir(stateDir, env);
    if (!realDiag) return false;

    const day = formatUtcDay(nowMs);
    const key = cacheKeyFor(realDiag);
    const cached = segmentCache.get(key);

    if (
      cached &&
      cached.day === day &&
      cached.maxSegmentBytes === segLimit &&
      cached.maxSegments === countLimit &&
      (monoNowMs - cached.checkedAt) < SEGMENT_CACHE_TTL_MS
    ) {
      if (cached.tripped) return false;
      if (cached.approxBytes + buf.length <= segLimit) {
        let nextSegmentExists = false;
        if (cached.index < MAX_SEGMENT_INDEX) {
          try {
            nextSegmentExists = Boolean(
              fs.lstatSync(path.join(realDiag, segmentFileName(day, cached.index + 1)), { throwIfNoEntry: false }),
            );
          } catch {
            nextSegmentExists = true;
          }
        }
        if (nextSegmentExists) {
          segmentCache.delete(key);
        } else {
          const filePath = path.join(realDiag, segmentFileName(day, cached.index));
          const res = tryAppendBuffer(filePath, buf, { create: false, maxSegmentBytes: segLimit });
          if (res.status === 'written') {
            cached.approxBytes = res.size;
            return true;
          }
          if (res.status === 'unsafe' || res.status === 'error') {
            segmentCache.delete(key);
            return false;
          }
          // 'missing' or 'full': clear cache and fall through to directory rescan.
          segmentCache.delete(key);
        }
      }
    }

    // Full scan & zero-lock rollover.
    const todayUtcMs = utcDayStartMs(nowMs);
    const cutoffUtcMs = todayUtcMs - retDays * MS_PER_DAY;
    const futureCutoffUtcMs = todayUtcMs + MS_PER_DAY;
    let segments = listSegmentsInDir(realDiag);
    let needsPrune = segments.length > countLimit ||
      segments.some(s => s.dayUtcMs < cutoffUtcMs || s.dayUtcMs > futureCutoffUtcMs);

    let todaySegments = segments.filter(s => s.dayKey === day);
    let candidateIndex = todaySegments.length > 0 ? todaySegments[todaySegments.length - 1].index : 0;
    let existingSet = new Set(todaySegments.map(s => s.index));
    let rescans = 0;

    while (candidateIndex <= MAX_SEGMENT_INDEX) {
      const name = segmentFileName(day, candidateIndex);
      const filePath = path.join(realDiag, name);
      const createdNew = !existingSet.has(candidateIndex);
      const res = tryAppendBuffer(filePath, buf, { create: createdNew, maxSegmentBytes: segLimit });

      if (res.status === 'written') {
        setSegmentCacheEntry(key, {
          day,
          index: candidateIndex,
          approxBytes: res.size,
          checkedAt: monoNowMs,
          maxSegmentBytes: segLimit,
          maxSegments: countLimit,
          tripped: false,
        });
        if (createdNew || needsPrune) {
          pruneSegments(realDiag, nowMs, countLimit, retDays, name);
        }
        return true;
      }
      if (res.status === 'full') {
        candidateIndex++;
        continue;
      }
      if (res.status === 'missing') {
        if (rescans < 2) {
          rescans++;
          segments = listSegmentsInDir(realDiag);
          needsPrune = needsPrune || segments.length > countLimit ||
            segments.some(s => s.dayUtcMs < cutoffUtcMs || s.dayUtcMs > futureCutoffUtcMs);
          todaySegments = segments.filter(s => s.dayKey === day);
          existingSet = new Set(todaySegments.map(s => s.index));
          candidateIndex = todaySegments.length > 0 ? todaySegments[todaySegments.length - 1].index : 0;
          continue;
        }
        // Fail open after bounded rescans rather than creating candidateIndex + 1, which could
        // resurrect an already-pruned lower segment behind a burst frontier.
        segmentCache.delete(key);
        return false;
      }
      // Unsafe or unexpected I/O error: fail-open without throwing.
      segmentCache.delete(key);
      return false;
    }

    // Circuit breaker: index 99 for today is full.
    setSegmentCacheEntry(key, {
      day,
      index: MAX_SEGMENT_INDEX,
      approxBytes: segLimit,
      checkedAt: monoNowMs,
      maxSegmentBytes: segLimit,
      maxSegments: countLimit,
      tripped: true,
    });
    if (needsPrune) {
      pruneSegments(realDiag, nowMs, countLimit, retDays, segmentFileName(day, MAX_SEGMENT_INDEX));
    }
    return false;
  } catch {
    return false;
  }
}

function flushSerializedEvents(events, {
  stateDir,
  env = process.env,
  stderr = process.stderr,
  config,
  maxSegmentBytes = DEFAULT_MAX_SEGMENT_BYTES,
  maxSegments = DEFAULT_MAX_SEGMENTS,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  monoNowMs = performance.now(),
}) {
  try {
    if (!events || events.length === 0) return;
    if (isUnsafeDebug(env)) return;
    const cfg = config ?? parseLogConfig(env);
    if (cfg.level === 'off') return;

    const lines = [];
    for (const ev of events) {
      if (!ev) continue;
      const line = `${JSON.stringify(ev)}\n`;
      if (Buffer.byteLength(line, 'utf8') <= MAX_LINE_BYTES) {
        lines.push(line);
      }
    }
    if (lines.length === 0) return;

    const segLimit = Number.isSafeInteger(maxSegmentBytes) && maxSegmentBytes > 0
      ? maxSegmentBytes
      : DEFAULT_MAX_SEGMENT_BYTES;
    const chunkLimit = Math.min(MAX_WRITE_CHUNK_BYTES, segLimit);

    let chunkParts = [];
    let chunkBytes = 0;

    const flushChunk = () => {
      if (chunkParts.length === 0) return;
      const text = chunkParts.join('');
      const buf = Buffer.from(text, 'utf8');
      chunkParts = [];
      chunkBytes = 0;
      appendPayloadToFileSink(buf, {
        stateDir,
        env,
        maxSegmentBytes: segLimit,
        maxSegments,
        retentionDays,
        nowMs,
        monoNowMs,
      });
      if (cfg.stderr) {
        writeStderrSafe(stderr, text);
      }
    };

    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (chunkParts.length > 0 && chunkBytes + lineBytes > chunkLimit) {
        flushChunk();
      }
      chunkParts.push(line);
      chunkBytes += lineBytes;
    }
    flushChunk();
  } catch {
    // Logging must never throw into callers.
  }
}

function mintTraceId(incoming) {
  if (typeof incoming === 'string' && TRACE_RE.test(incoming)) return incoming;
  return randomBytes(8).toString('hex');
}

function clampMs(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(3_600_000, Math.max(0, Math.round(value)));
}

function extractErrCode(error) {
  const candidates = [error?.code, error?.cause?.code];
  for (const code of candidates) {
    if (typeof code === 'string' && ERR_CODE_RE.test(code)) return code;
  }
  return undefined;
}

function buildContextEvent(ctx, fields, { includeFinishMeta = false } = {}) {
  const nowMs = ctx.now();
  const base = {
    v: DIAGNOSTIC_SCHEMA_VERSION,
    ts: new Date(nowMs).toISOString(),
    pid: process.pid,
    trace: ctx.trace,
  };
  for (const key of CONTEXT_INHERITED_KEYS) {
    if (ctx[key] !== undefined) base[key] = ctx[key];
  }
  if (includeFinishMeta) {
    for (const key of FINISH_META_KEYS) {
      if (ctx.finishMeta[key] !== undefined) base[key] = ctx.finishMeta[key];
    }
    if (ctx.finishMeta.counts) {
      base.counts = { ...ctx.finishMeta.counts };
    }
  }
  if (isPlainObject(fields)) {
    const mergedCounts = base.counts && isPlainObject(fields.counts)
      ? { ...base.counts, ...fields.counts }
      : (fields.counts !== undefined ? fields.counts : base.counts);
    Object.assign(base, fields);
    if (mergedCounts !== undefined) base.counts = mergedCounts;
  }
  return sanitizeEvent(base);
}

function pushBufferedSpan(ctx, sanitized) {
  if (!sanitized) return;
  if (ctx.buffer.length >= MAX_BUFFERED_SPANS) {
    ctx.buffer.shift();
  }
  ctx.buffer.push(sanitized);
}

function shouldTriggerFlightRecorder(ctx, sanitized, { isSpan = false, slow = false } = {}) {
  const level = ctx.config.level;
  if (level === 'off' || ctx.unsafeDebug) return 'drop';
  if (level === 'debug') return 'flush_all';
  if (ctx.flushed) return 'flush_all';

  const isError = sanitized.lvl === 'error' || (sanitized.ok === false && sanitized.lvl !== 'warn');
  const isWarnOrFailure = isError || sanitized.lvl === 'warn' || sanitized.ok === false || slow ||
    (typeof sanitized.ms === 'number' && sanitized.ms >= ctx.slowPhaseMs);

  if (level === 'error') {
    return isError ? 'flush_all' : 'buffer';
  }
  if (level === 'warn') {
    return isWarnOrFailure ? 'flush_all' : 'buffer';
  }
  // level === 'info'
  if (isWarnOrFailure) return 'flush_all';
  if (!isSpan && sanitized.lvl === 'info') return 'flush_single';
  return 'buffer';
}

function recordInContext(ctx, rawFields, opts = {}) {
  try {
    if (!ctx || ctx.unsafeDebug || ctx.config.level === 'off') return;
    const sanitized = buildContextEvent(ctx, rawFields);
    if (!sanitized) return;

    const action = shouldTriggerFlightRecorder(ctx, sanitized, opts);
    if (action === 'drop') return;
    if (action === 'buffer') {
      pushBufferedSpan(ctx, sanitized);
      return;
    }
    if (action === 'flush_single') {
      flushSerializedEvents([sanitized], {
        stateDir: opts.stateDir ?? ctx.stateDir,
        env: opts.env ?? ctx.env,
        stderr: opts.stderr ?? ctx.stderr,
        config: opts.config ?? ctx.config,
        maxSegmentBytes: opts.maxSegmentBytes ?? ctx.maxSegmentBytes,
        maxSegments: opts.maxSegments ?? ctx.maxSegments,
        retentionDays: opts.retentionDays ?? ctx.retentionDays,
        nowMs: ctx.now(),
        monoNowMs: ctx.monoNow(),
      });
      return;
    }
    // flush_all: flush all buffered prior spans + triggering event in one atomic batch.
    const batch = ctx.buffer.length > 0 ? [...ctx.buffer, sanitized] : [sanitized];
    ctx.buffer = [];
    ctx.flushed = true;
    flushSerializedEvents(batch, {
      stateDir: opts.stateDir ?? ctx.stateDir,
      env: opts.env ?? ctx.env,
      stderr: opts.stderr ?? ctx.stderr,
      config: opts.config ?? ctx.config,
      maxSegmentBytes: opts.maxSegmentBytes ?? ctx.maxSegmentBytes,
      maxSegments: opts.maxSegments ?? ctx.maxSegments,
      retentionDays: opts.retentionDays ?? ctx.retentionDays,
      nowMs: ctx.now(),
      monoNowMs: ctx.monoNow(),
    });
  } catch {
    // Fail-open.
  }
}

function diagReasonOf(error) {
  const outcomeReason = error?.outcome?.reason;
  if (typeof outcomeReason === 'string' && Object.hasOwn(REASONS, outcomeReason)) return outcomeReason;
  if (error?.deliveryUnknown === true) return 'delivery_unconfirmed';
  return reasonOf(error);
}

function finalizeContext(ctx, { threw = false, error } = {}) {
  try {
    if (!ctx || ctx.unsafeDebug || ctx.config.level === 'off') return;
    const elapsedMs = clampMs(ctx.monoNow() - ctx.startedAt);
    const overrides = { phase: 'finish', ms: elapsedMs };

    if (threw) {
      overrides.ok = false;
      overrides.lvl = ctx.finishMeta.lvl ?? 'error';
      overrides.reason = ctx.finishMeta.reason ?? diagReasonOf(error);
      const errCode = ctx.finishMeta.err_code ?? extractErrCode(error);
      if (errCode) overrides.err_code = errCode;
      if (ctx.finishMeta.delivered === undefined) {
        if (error?.outcome?.delivered !== undefined) overrides.delivered = error.outcome.delivered;
        else if (error?.deliveryUnknown === true) overrides.delivered = 'unknown';
      }
      if (ctx.finishMeta.retry === undefined && error?.outcome?.retry !== undefined) {
        overrides.retry = error.outcome.retry;
      }
    } else {
      const ok = ctx.finishMeta.ok ?? true;
      overrides.ok = ok;
      const isSlow = elapsedMs >= ctx.slowCallMs;
      const isDegraded =
        ok === false ||
        ctx.finishMeta.delivered === 'unknown' ||
        ctx.finishMeta.counts?.partial === true ||
        (typeof ctx.finishMeta.counts?.issues === 'number' && ctx.finishMeta.counts.issues > 0) ||
        (typeof ctx.finishMeta.counts?.warnings === 'number' && ctx.finishMeta.counts.warnings > 0);
      if (ctx.finishMeta.lvl !== undefined) {
        overrides.lvl = ctx.finishMeta.lvl;
      } else if (ok === false) {
        overrides.lvl = 'error';
      } else if (isDegraded || isSlow) {
        overrides.lvl = 'warn';
      } else {
        overrides.lvl = 'info';
      }
    }

    const sanitized = buildContextEvent(ctx, overrides, { includeFinishMeta: true });
    if (!sanitized) return;

    const level = ctx.config.level;
    const isSlow = elapsedMs >= ctx.slowCallMs;
    const isError = threw || sanitized.lvl === 'error' || (sanitized.ok === false && sanitized.lvl !== 'warn');
    const isDegradedOrSlow = isError || sanitized.lvl === 'warn' || sanitized.ok === false || isSlow ||
      sanitized.delivered === 'unknown' ||
      sanitized.counts?.partial === true ||
      (typeof sanitized.counts?.issues === 'number' && sanitized.counts.issues > 0) ||
      (typeof sanitized.counts?.warnings === 'number' && sanitized.counts.warnings > 0);

    let shouldFlush = false;
    let includeBuffer = false;

    if (level === 'debug') {
      shouldFlush = true;
      includeBuffer = true;
    } else if (ctx.flushed) {
      shouldFlush = true;
      includeBuffer = true;
    } else if (level === 'error') {
      if (isError) {
        shouldFlush = true;
        includeBuffer = true;
      }
    } else if (level === 'warn') {
      if (isDegradedOrSlow) {
        shouldFlush = true;
        includeBuffer = true;
      }
    } else if (level === 'info') {
      if (isDegradedOrSlow) {
        shouldFlush = true;
        includeBuffer = true;
      } else if (!ctx.quietSuccess) {
        shouldFlush = true;
        includeBuffer = false;
      }
    }

    if (!shouldFlush) {
      ctx.buffer = [];
      return;
    }

    const batch = includeBuffer && ctx.buffer.length > 0 ? [...ctx.buffer, sanitized] : [sanitized];
    ctx.buffer = [];
    ctx.flushed = true;
    flushSerializedEvents(batch, {
      stateDir: ctx.stateDir,
      env: ctx.env,
      stderr: ctx.stderr,
      config: ctx.config,
      maxSegmentBytes: ctx.maxSegmentBytes,
      maxSegments: ctx.maxSegments,
      retentionDays: ctx.retentionDays,
      nowMs: ctx.now(),
      monoNowMs: ctx.monoNow(),
    });
  } catch {
    // Fail-open.
  }
}

/**
 * Run a synchronous or async operation inside an AsyncLocalStorage flight-recorder context.
 * On default `warn` level, fast healthy calls perform zero disk writes.
 */
export function runWithDiagContext(options, fn) {
  const opts = isPlainObject(options) ? options : {};
  const parent = diagStorage.getStore();
  const env = opts.env ?? parent?.env ?? process.env;
  const now = typeof opts.now === 'function' ? opts.now : (parent?.now ?? (() => Date.now()));
  const monoNow = typeof opts.monoNow === 'function' ? opts.monoNow : (parent?.monoNow ?? (() => performance.now()));
  const trace = typeof opts.trace === 'string' && TRACE_RE.test(opts.trace)
    ? opts.trace
    : (parent?.trace ?? mintTraceId());

  const ctx = {
    trace,
    stateDir: opts.stateDir ?? parent?.stateDir,
    env,
    stderr: opts.stderr ?? parent?.stderr ?? process.stderr,
    config: parseLogConfig(env),
    unsafeDebug: isUnsafeDebug(env),
    comp: opts.comp ?? parent?.comp,
    op: opts.op ?? parent?.op,
    app: opts.app ?? parent?.app,
    from: opts.from ?? parent?.from,
    client: opts.client ?? parent?.client,
    transport: opts.transport ?? parent?.transport,
    target_ref: opts.target_ref ?? parent?.target_ref,
    msg_ref: opts.msg_ref ?? parent?.msg_ref,
    quietSuccess: Boolean(opts.quietSuccess),
    slowPhaseMs: opts.slowPhaseMs === Infinity || (Number.isFinite(opts.slowPhaseMs) && opts.slowPhaseMs >= 0) ? opts.slowPhaseMs : 2000,
    slowCallMs: opts.slowCallMs === Infinity || (Number.isFinite(opts.slowCallMs) && opts.slowCallMs >= 0) ? opts.slowCallMs : 3000,
    maxSegmentBytes: opts.maxSegmentBytes ?? parent?.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES,
    maxSegments: opts.maxSegments ?? parent?.maxSegments ?? DEFAULT_MAX_SEGMENTS,
    retentionDays: opts.retentionDays ?? parent?.retentionDays ?? DEFAULT_RETENTION_DAYS,
    now,
    monoNow,
    startedAt: monoNow(),
    buffer: [],
    flushed: false,
    finishMeta: {},
  };

  return diagStorage.run(ctx, () => {
    let result;
    try {
      result = fn();
    } catch (error) {
      finalizeContext(ctx, { threw: true, error });
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        value => {
          finalizeContext(ctx, { threw: false });
          return value;
        },
        error => {
          finalizeContext(ctx, { threw: true, error });
          throw error;
        },
      );
    }
    finalizeContext(ctx, { threw: false });
    return result;
  });
}

/** Return the active 16-hex trace ID inside a diagnostic context, or `undefined` outside one. */
export function currentTraceId() {
  return diagStorage.getStore()?.trace;
}

/** Run `fn` detached from any active AsyncLocalStorage diagnostic context (e.g., background indexers). */
export function runOutsideDiagContext(fn) {
  return diagStorage.exit(fn);
}

/** Attach stateDir or allowlisted context/finish metadata to the active diagnostic context. */
export function annotateDiag(fields) {
  try {
    const ctx = diagStorage.getStore();
    if (!ctx || !isPlainObject(fields)) return;
    if (typeof fields.stateDir === 'string' && fields.stateDir.trim()) {
      ctx.stateDir = fields.stateDir;
    }
    for (const key of CONTEXT_INHERITED_KEYS) {
      if (fields[key] !== undefined) ctx[key] = fields[key];
    }
    for (const key of FINISH_META_KEYS) {
      if (fields[key] !== undefined) ctx.finishMeta[key] = fields[key];
    }
    if (isPlainObject(fields.counts)) {
      ctx.finishMeta.counts = { ...(ctx.finishMeta.counts ?? {}), ...fields.counts };
    }
  } catch {
    // Fail-open.
  }
}

/**
 * Time a synchronous or async phase span with monotonic performance.now(),
 * allowing `fn` to call `span.annotate(...)` and rethrowing any error untouched.
 */
export function diagSpan(meta, fn) {
  const ctx = diagStorage.getStore();
  const baseMeta = typeof meta === 'string' ? { phase: meta } : (isPlainObject(meta) ? meta : {});
  const monoNow = ctx?.monoNow ?? (() => performance.now());
  const start = monoNow();
  const spanFields = {};
  const span = {
    trace: ctx?.trace,
    annotate(fields) {
      try {
        if (!isPlainObject(fields)) return;
        const mergedCounts = spanFields.counts && isPlainObject(fields.counts)
          ? { ...spanFields.counts, ...fields.counts }
          : fields.counts;
        Object.assign(spanFields, fields);
        if (mergedCounts !== undefined) spanFields.counts = mergedCounts;
      } catch {
        // Fail-open.
      }
    },
  };

  const recordSuccess = () => {
    try {
      const ms = clampMs(monoNow() - start);
      const mergedCounts = isPlainObject(baseMeta.counts) && isPlainObject(spanFields.counts)
        ? { ...baseMeta.counts, ...spanFields.counts }
        : (spanFields.counts ?? baseMeta.counts);
      const merged = { ...baseMeta, ...spanFields, ms };
      if (mergedCounts !== undefined) merged.counts = mergedCounts;
      if (merged.ok === undefined) merged.ok = true;
      const slow = ctx ? ms >= ctx.slowPhaseMs : false;
      if (merged.lvl === undefined) {
        if (merged.ok === false) merged.lvl = 'error';
        else if (slow) merged.lvl = 'warn';
        else merged.lvl = 'debug';
      }
      if (ctx) {
        recordInContext(ctx, merged, { isSpan: true, slow });
      } else if (baseMeta.stateDir || baseMeta.env) {
        diagEvent(merged, { stateDir: baseMeta.stateDir, env: baseMeta.env });
      }
    } catch {
      // Fail-open.
    }
  };

  const recordError = error => {
    try {
      const ms = clampMs(monoNow() - start);
      const mergedCounts = isPlainObject(baseMeta.counts) && isPlainObject(spanFields.counts)
        ? { ...baseMeta.counts, ...spanFields.counts }
        : (spanFields.counts ?? baseMeta.counts);
      const merged = { ...baseMeta, ...spanFields, ms, ok: false };
      if (mergedCounts !== undefined) merged.counts = mergedCounts;
      if (merged.lvl === undefined) merged.lvl = 'error';
      if (merged.reason === undefined) merged.reason = diagReasonOf(error);
      if (merged.err_code === undefined) {
        const code = extractErrCode(error);
        if (code) merged.err_code = code;
      }
      if (merged.delivered === undefined) {
        if (error?.outcome?.delivered !== undefined) merged.delivered = error.outcome.delivered;
        else if (error?.deliveryUnknown === true) merged.delivered = 'unknown';
      }
      if (merged.retry === undefined && error?.outcome?.retry !== undefined) {
        merged.retry = error.outcome.retry;
      }
      if (ctx) {
        recordInContext(ctx, merged, { isSpan: true });
      } else if (baseMeta.stateDir || baseMeta.env) {
        diagEvent(merged, { stateDir: baseMeta.stateDir, env: baseMeta.env });
      }
    } catch {
      // Fail-open.
    }
  };

  let result;
  try {
    result = fn(span);
  } catch (error) {
    recordError(error);
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      value => {
        recordSuccess();
        return value;
      },
      error => {
        recordError(error);
        throw error;
      },
    );
  }
  recordSuccess();
  return result;
}

/**
 * Emit a diagnostic event inside an active context or standalone.
 * Fail-open: never throws into callers.
 */
export function diagEvent(fields, {
  stateDir,
  env,
  stderr,
  maxSegmentBytes,
  maxSegments,
  retentionDays,
  now,
} = {}) {
  try {
    if (!isPlainObject(fields)) return;
    const ctx = diagStorage.getStore();
    const effectiveEnv = env ?? ctx?.env ?? process.env;
    if (isUnsafeDebug(effectiveEnv)) return;

    const config = env ? parseLogConfig(env) : (ctx?.config ?? parseLogConfig(effectiveEnv));
    if (config.level === 'off') return;

    const lvl = typeof fields.lvl === 'string' && LVL_SET.has(fields.lvl)
      ? fields.lvl
      : (fields.ok === false ? 'error' : 'info');

    if (ctx) {
      const eventFields = { ...fields, lvl };
      if (env && env !== ctx.env) {
        const sanitized = buildContextEvent(ctx, eventFields);
        if (!sanitized) return;
        if (LEVEL_RANK[sanitized.lvl] >= LEVEL_RANK[config.level]) {
          flushSerializedEvents([sanitized], {
            stateDir: stateDir ?? ctx.stateDir,
            env: effectiveEnv,
            stderr: stderr ?? ctx.stderr,
            config,
            maxSegmentBytes: maxSegmentBytes ?? ctx.maxSegmentBytes,
            maxSegments: maxSegments ?? ctx.maxSegments,
            retentionDays: retentionDays ?? ctx.retentionDays,
            nowMs: typeof now === 'function' ? now() : ctx.now(),
            monoNowMs: ctx.monoNow(),
          });
        }
        return;
      }
      recordInContext(ctx, eventFields, {
        isSpan: false,
        stateDir: stateDir ?? ctx.stateDir,
        env: effectiveEnv,
        stderr: stderr ?? ctx.stderr,
        config,
        maxSegmentBytes: maxSegmentBytes ?? ctx.maxSegmentBytes,
        maxSegments: maxSegments ?? ctx.maxSegments,
        retentionDays: retentionDays ?? ctx.retentionDays,
      });
      return;
    }

    // Standalone event outside any runWithDiagContext.
    if (LEVEL_RANK[lvl] < LEVEL_RANK[config.level]) return;
    const nowMs = typeof now === 'function' ? now() : Date.now();
    const sanitized = sanitizeEvent({
      v: DIAGNOSTIC_SCHEMA_VERSION,
      ts: new Date(nowMs).toISOString(),
      pid: process.pid,
      ...fields,
      lvl,
    });
    if (!sanitized) return;

    flushSerializedEvents([sanitized], {
      stateDir,
      env: effectiveEnv,
      stderr: stderr ?? process.stderr,
      config,
      maxSegmentBytes: maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES,
      maxSegments: maxSegments ?? DEFAULT_MAX_SEGMENTS,
      retentionDays: retentionDays ?? DEFAULT_RETENTION_DAYS,
      nowMs,
      monoNowMs: performance.now(),
    });
  } catch {
    // Fail-open.
  }
}

function readSegmentBounded(filePath, maxBytes = MAX_READ_SEGMENT_BYTES) {
  let before;
  try {
    before = fs.lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return null;

  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) return null;
    if (before.ino !== 0n && (before.dev !== opened.dev || before.ino !== opened.ino)) return null;

    const maxBig = BigInt(maxBytes);
    const truncatedHead = opened.size > maxBig;
    const startOffset = truncatedHead ? Number(opened.size - maxBig) : 0;
    const toRead = truncatedHead ? maxBytes : Number(opened.size);
    if (toRead <= 0) return { text: '', truncatedHead: false };
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, startOffset + offset);
      if (n === 0) break;
      offset += n;
    }
    return { text: buf.subarray(0, offset).toString('utf8'), truncatedHead };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function scanDiagnosticEvents({
  stateDir,
  env = process.env,
  limit = 50,
  predicate,
} = {}) {
  try {
    const effectiveLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 50;
    if (effectiveLimit === 0) return [];

    const realDiag = openExistingDiagnosticsDir(stateDir, env);
    if (!realDiag) return [];

    const allSegments = listSegmentsInDir(realDiag);
    const segments = allSegments.length > MAX_READ_SEGMENTS
      ? allSegments.slice(-MAX_READ_SEGMENTS)
      : allSegments;

    // Work back from the tail so a short doctor report does not collect every
    // matching event across all retained segments before dropping most of them.
    const matched = [];
    for (let index = segments.length - 1; index >= 0; index--) {
      const seg = segments[index];
      const filePath = path.join(realDiag, seg.name);
      const read = readSegmentBounded(filePath, MAX_READ_SEGMENT_BYTES);
      if (!read || !read.text) continue;

      const rawLines = read.text.split('\n');
      // When capped to the last maxBytes of an oversized segment, drop rawLines[0]
      // because the byte window may begin mid-line.
      const firstIndex = read.truncatedHead ? 1 : 0;

      for (let i = rawLines.length - 1; i >= firstIndex; i--) {
        const line = rawLines[i].endsWith('\r') ? rawLines[i].slice(0, -1) : rawLines[i];
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') + 1 > MAX_LINE_BYTES) continue;

        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isPlainObject(parsed)) continue;
        if (parsed.v !== DIAGNOSTIC_SCHEMA_VERSION) continue;
        if (!isValidIsoUtc(parsed.ts)) continue;
        if (typeof parsed.lvl !== 'string' || !LVL_SET.has(parsed.lvl)) continue;

        const clean = sanitizeEvent(parsed);
        if (!clean) continue;
        if (!Object.hasOwn(parsed, 'pid')) delete clean.pid;
        if (predicate && !predicate(clean)) continue;
        matched.push(clean);
        if (matched.length === effectiveLimit) return matched.reverse();
      }
    }

    return matched.reverse();
  } catch {
    return [];
  }
}

/**
 * Bounded, symlink-safe chronological reader for persisted diagnostic JSONL segments.
 * Never creates stateDir or diagnostics/; skips malformed lines and re-sanitizes every event.
 */
export function readDiagnosticEvents({
  stateDir,
  env = process.env,
  limit = 50,
  errorsOnly = false,
  trace,
  app,
  op,
  sinceMs,
  now = Date.now(),
} = {}) {
  const normalizedTrace = typeof trace === 'string' && trace.trim() ? trace.trim().toLowerCase() : undefined;
  const normalizedApp = typeof app === 'string' && app.trim() ? app.trim() : undefined;
  const normalizedOp = typeof op === 'string' && op.trim() ? op.trim() : undefined;
  const hasSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs) && sinceMs >= 0;
  const minTs = hasSince ? now - sinceMs : -Infinity;

  return scanDiagnosticEvents({
    stateDir,
    env,
    limit,
    predicate(ev) {
      if (hasSince && Date.parse(ev.ts) < minTs) return false;
      if (errorsOnly && ev.lvl !== 'error' && ev.ok !== false) return false;
      if (normalizedTrace && ev.trace !== normalizedTrace) return false;
      if (normalizedApp && ev.app !== normalizedApp && !(ev.app === undefined && ev.comp === normalizedApp)) {
        return false;
      }
      if (normalizedOp && ev.op !== normalizedOp) return false;
      return true;
    },
  });
}

/**
 * Return up to `limit` recent error/warn/slow events within `windowMs`, excluding `bridge_doctor`,
 * stripped of `pid`, `host_pid`, `target_ref`, `msg_ref`, and `v` for safe model context inclusion.
 */
export function readRecentDoctorDiagnostics({
  stateDir,
  env = process.env,
  limit = 6,
  windowMs = 30 * 60_000,
  now = Date.now(),
} = {}) {
  const effectiveWindow = typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs >= 0
    ? windowMs
    : 30 * 60_000;
  const minTs = now - effectiveWindow;
  const maxTs = now + 5 * 60_000;

  const events = scanDiagnosticEvents({
    stateDir,
    env,
    limit,
    predicate(ev) {
      if (ev.op === 'bridge_doctor') return false;
      const tsMs = Date.parse(ev.ts);
      if (tsMs < minTs || tsMs > maxTs) return false;
      if (ev.lvl === 'error' || ev.lvl === 'warn' || ev.ok === false) return true;
      if (ev.op === 'claude_mod_inbox') return false;
      return typeof ev.ms === 'number' && ev.ms >= 2000;
    },
  });

  return events.map(ev => {
    const slim = {};
    for (const key of Object.keys(ev)) {
      if (!DOCTOR_STRIP_KEYS.has(key)) slim[key] = ev[key];
    }
    return slim;
  });
}

/**
 * Read-only summary of diagnostic segment files and total bytes (never creates directories).
 */
export function diagnosticStorageSummary({ stateDir, env = process.env } = {}) {
  try {
    const realDiag = openExistingDiagnosticsDir(stateDir, env);
    if (!realDiag) return { exists: false, segmentCount: 0, totalBytes: 0, segments: [] };
    const segments = listSegmentsInDir(realDiag);
    let totalBytes = 0;
    const details = [];
    for (const seg of segments) {
      const filePath = path.join(realDiag, seg.name);
      try {
        const st = fs.lstatSync(filePath);
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue;
        totalBytes += st.size;
        details.push({ name: seg.name, bytes: st.size });
      } catch {
        // Ignore racing deletions.
      }
    }
    return {
      exists: true,
      segmentCount: details.length,
      totalBytes,
      segments: details,
    };
  } catch {
    return { exists: false, segmentCount: 0, totalBytes: 0, segments: [] };
  }
}
