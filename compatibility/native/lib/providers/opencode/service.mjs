// Loopback-only service discovery, registration validation, and /api/info verification for OpenCode v2.
// Security invariants: fail-closed on symlinks, >64 KiB files, non-loopback URLs/DNS, embedded credentials,
// HTTP proxies/redirects, unsafe NODE_DEBUG tracing, PID/version mismatches, and never emit passwords or Authorization headers in outputs.
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { CallDeadlineError, isCancelledError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { isLocalAbsolutePath } from '../../child-env.mjs';
import { diagSpan } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import { processAlive } from '../../state-lock.mjs';
import { readEnv, resolveHomeDir } from './binary.mjs';

export const MAX_SERVICE_FILE_BYTES = 64 * 1024;
export const MAX_INFO_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const SERVICE_FILE_RETRY_MS = 1_000;
const SERVICE_JSON_RETRY_MS = 250;
const SERVICE_JSON_STALE_MTIME_MS = 2_000;
export const channelSortKey = channel => `service-${channel}.json`;

export function compareChannelSortKeys(a, b) {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  if (aLower < bLower) return -1;
  if (aLower > bLower) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const CHANNEL_FILE_RE = /^service-[A-Za-z0-9._-]{1,64}\.json$/;
const LOOPBACK_URL_RE = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})\/?$/i;
const LOOPBACK_REQUEST_PREFIX_RE = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})(?:[/?#]|$)/i;
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);
const PRE_CONNECT_UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ENOTFOUND',
]);
const PROBE_TIMEOUT_SENTINEL = Object.freeze({ code: 'OPENCODE_TIMEOUT' });
const ISSUE_CHANNEL = Symbol('issueChannel');
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function tagIssueChannel(issue, entry) {
  issue[ISSUE_CHANNEL] = { channel: entry.channel, sortKey: entry.sortKey };
  return issue;
}

/**
 * Fail closed when Node debug tracing could log OpenCode credentials or prompt text.
 */
export function assertSafeNodeDebug(env = process.env) {
  if (hasUnsafeNodeDebug(env) || hasUnsafeNodeDebug(process.env)) {
    throw failure(
      `Node debug tracing can expose OpenCode credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`,
      'access_denied',
      { deliveryUnknown: false },
    );
  }
}

/**
 * Strict loopback IP verification (127.0.0.1 or ::1 only).
 */
export function isStrictLoopbackIp(address) {
  if (typeof address !== 'string') return false;
  const family = net.isIP(address);
  if (family === 4) return address === '127.0.0.1';
  if (family === 6) return address === '::1';
  return false;
}

/**
 * Resolve OpenCode's XDG state directory where service.json is written:
 * 1. XDG_STATE_HOME/opencode (ignored if relative or UNC/SMB per XDG spec)
 * 2. <homeDir>/.local/state/opencode
 */
export function resolveOpenCodeStateDir(env = process.env, { homeDir, platform = process.platform, fallbackToOsHome = true } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const xdgState = readEnv(env, 'XDG_STATE_HOME', platform).trim();
  if (xdgState && isLocalAbsolutePath(xdgState, platform)) return pathMod.join(xdgState, 'opencode');
  const home = resolveHomeDir(env, { homeDir, platform, fallbackToOsHome });
  if (!home || !isLocalAbsolutePath(home, platform)) return null;
  return pathMod.join(home, '.local', 'state', 'opencode');
}

/**
 * Fail-closed validation for OpenCode loopback HTTP URLs.
 * Refuses non-http schemes, non-loopback hosts, omitted/invalid ports, userinfo, non-root paths,
 * query strings, hashes, and shorthand IP notations. Never echoes raw input in errors.
 */
export function validateLoopbackUrl(rawUrl, { reason = 'invalid_argument' } = {}) {
  const invalid = () => failure(
    'OpenCode service URL must be a loopback http:// URL with an explicit port and no credentials or path.',
    reason,
  );
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl !== rawUrl.trim() || /[\r\n\0\t @]/.test(rawUrl)) {
    throw invalid();
  }
  const match = LOOPBACK_URL_RE.exec(rawUrl);
  if (!match) throw invalid();
  const host = match[1].toLowerCase();
  const port = Number.parseInt(match[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw invalid();
  }
  if (
    parsed.protocol !== 'http:' ||
    !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw invalid();
  }
  return `http://${host}:${port}`;
}

/**
 * Build an HTTP Basic Authorization header value, or null when no password is configured.
 * Rejects control characters without ever reflecting credentials in error messages.
 */
export function basicAuthHeader(username = 'opencode', password = '') {
  if (password === undefined || password === null || password === '') return null;
  if (typeof password !== 'string' || /[\r\n\0]/.test(password)) {
    throw failure('OpenCode service credentials contain invalid characters.', 'route_unverified');
  }
  const user = typeof username === 'string' && username.trim() ? username : 'opencode';
  if (/[:\r\n\0]/.test(user)) {
    throw failure('OpenCode service username contains invalid characters.', 'route_unverified');
  }
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

// process.kill(pid, 0) accepts a signed 32-bit PID. Out-of-range values are damaged
// registrations and must never be treated as evidence of standalone mode.
function validServicePid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

/**
 * True when discovery saw a damaged registration or any registration backed by a live PID (or non-disk override).
 */
export function hasLiveOrDamagedRegistration(discovered, { isAlive = processAlive } = {}) {
  if (!discovered) return false;
  if (Array.isArray(discovered.issues) && discovered.issues.length > 0) return true;
  return (discovered.registrations ?? []).some(
    reg => !reg.fromDisk || (validServicePid(reg.pid) && isAlive(reg.pid)),
  );
}

function isContainedInDir(parentReal, childReal, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rel = pathMod.relative(parentReal, childReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}

function checkPosixSafety(stat, label, platform) {
  if (platform === 'win32') return;
  if (typeof process.getuid === 'function' && (typeof stat.uid === 'bigint' || typeof stat.uid === 'number')) {
    const uid = typeof stat.uid === 'bigint' ? stat.uid : BigInt(stat.uid);
    if (uid !== BigInt(process.getuid())) {
      throw failure(`${label} must be owned by the current user.`, 'state_unavailable');
    }
  }
  if (typeof stat.mode === 'bigint' || typeof stat.mode === 'number') {
    const mode = typeof stat.mode === 'bigint' ? stat.mode : BigInt(stat.mode);
    if ((mode & 0o002n) !== 0n) {
      throw failure(`${label} must not be world-writable.`, 'state_unavailable');
    }
  }
}

function isTransientServiceReadError(error, platform, source) {
  const code = error?.code;
  // An enumerated file can disappear briefly during a rewrite. A persistent gap is a damaged registration.
  if (code === 'ENOENT' && source === 'disk') return true;
  if (code === 'SERVICE_FILE_CHANGED' || code === 'EBUSY') return true;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

function waitForServiceRetry(until, now = () => performance.now()) {
  const remaining = until - now();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuf, 0, 0, Math.min(10, remaining));
  return true;
}

async function waitForServiceRetryAsync(until, signal, now = () => performance.now()) {
  throwIfStopped(signal);
  const remaining = Math.min(until - now(), remainingMs(signal));
  if (remaining <= 0) {
    throwIfStopped(signal);
    return false;
  }
  const waitMs = Math.max(1, Math.min(10, Math.ceil(remaining)));
  try {
    await delay(waitMs, undefined, { signal });
  } catch {
    throwIfStopped(signal);
  }
  throwIfStopped(signal);
  return true;
}

const STAT_OPTIONS = Object.freeze({ bigint: true });

function statMtimeMs(stat) {
  if (typeof stat?.mtimeNs === 'bigint') return Number(stat.mtimeNs / 1_000_000n);
  if (typeof stat?.mtimeMs === 'bigint') return Number(stat.mtimeMs);
  return typeof stat?.mtimeMs === 'number' && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
}

function statSizeBigInt(stat) {
  if (typeof stat?.size === 'bigint') return stat.size;
  if (typeof stat?.size === 'number' && Number.isSafeInteger(stat.size) && stat.size >= 0) return BigInt(stat.size);
  return null;
}

function sameStatValue(a, b) {
  if (a === b) return true;
  if ((typeof a === 'bigint' || Number.isInteger(a)) && (typeof b === 'bigint' || Number.isInteger(b))) {
    return BigInt(a) === BigInt(b);
  }
  return false;
}

function sameJsonSnapshot(a, b) {
  return Boolean(
    a && b &&
    sameStatValue(a.dev, b.dev) &&
    sameStatValue(a.ino, b.ino) &&
    sameStatValue(a.size, b.size) &&
    sameStatValue(a.mtimeNs, b.mtimeNs) &&
    sameStatValue(a.ctimeNs, b.ctimeNs) &&
    a.mtimeMs === b.mtimeMs &&
    a.text === b.text,
  );
}

function nextJsonRetryUntil(snapshot, state, hardUntil, nowMs) {
  if (!sameJsonSnapshot(state.lastSnapshot, snapshot)) {
    state.lastSnapshot = snapshot;
    state.stableSince = nowMs;
    const target = Math.min(hardUntil, nowMs + SERVICE_JSON_RETRY_MS);
    return target > nowMs ? target : null;
  }
  if (snapshot.mtimeMs !== null && (Date.now() - snapshot.mtimeMs) > SERVICE_JSON_STALE_MTIME_MS) {
    return null;
  }
  const stableDeadline = Math.min(hardUntil, state.stableSince + SERVICE_JSON_RETRY_MS);
  return stableDeadline > nowMs ? stableDeadline : null;
}

function isPreConnectUnreachableError(error) {
  if (PRE_CONNECT_UNREACHABLE_CODES.has(error?.code)) return true;
  if (Array.isArray(error?.errors) && error.errors.length > 0) {
    return error.errors.every(item => PRE_CONNECT_UNREACHABLE_CODES.has(item?.code));
  }
  return false;
}

function decodeStrictUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const err = new Error('OpenCode payload is not valid UTF-8.');
    err.code = 'INVALID_UTF8';
    throw err;
  }
}

function sameNode(a, b) {
  return sameStatValue(a.dev, b.dev) && sameStatValue(a.ino, b.ino);
}

function sameEntry(a, b) {
  return sameNode(a, b) &&
    sameStatValue(a.size, b.size) &&
    sameStatValue(a.mtimeNs, b.mtimeNs) &&
    sameStatValue(a.ctimeNs, b.ctimeNs);
}

function readServiceRegistrationOnce(filePath, { source = 'disk', channel = 'default', sortKey, platform = process.platform, fsImpl = fs } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const maxBytesBigInt = BigInt(MAX_SERVICE_FILE_BYTES);
  const dir = pathMod.dirname(filePath);
  const dirBefore = fsImpl.lstatSync(dir, STAT_OPTIONS);
  if (!dirBefore.isDirectory() || dirBefore.isSymbolicLink()) {
    throw failure('OpenCode service registration directory is unsafe.', 'state_unavailable');
  }
  checkPosixSafety(dirBefore, 'OpenCode service registration directory', platform);
  const dirRealBefore = fsImpl.realpathSync(dir);

  const before = fsImpl.lstatSync(filePath, STAT_OPTIONS);
  const beforeSize = statSizeBigInt(before);
  if (!before.isFile() || before.isSymbolicLink() || beforeSize === null || beforeSize > maxBytesBigInt) {
    throw failure('OpenCode service registration file is unsafe or exceeds size limits.', 'state_unavailable');
  }
  checkPosixSafety(before, 'OpenCode service registration file', platform);
  const fileRealBefore = fsImpl.realpathSync(filePath);
  if (!isContainedInDir(dirRealBefore, fileRealBefore, platform)) {
    throw failure('OpenCode service registration file escapes its directory.', 'state_unavailable');
  }

  let fd;
  try {
    fd = fsImpl.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw failure('OpenCode service registration file is unsafe or exceeds size limits.', 'state_unavailable');
    }
    throw error;
  }

  let value;
  try {
    const opened = fsImpl.fstatSync(fd, STAT_OPTIONS);
    const openedSize = statSizeBigInt(opened);
    if (!opened.isFile() || openedSize === null || openedSize > maxBytesBigInt) {
      throw failure('OpenCode service registration file is unsafe or exceeds size limits.', 'state_unavailable');
    }
    if (!sameEntry(opened, before)) {
      const changed = new Error('OpenCode service registration file changed while opening.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }
    checkPosixSafety(opened, 'OpenCode service registration file', platform);

    const expectedBytes = Number(openedSize);
    const data = Buffer.allocUnsafe(Math.min(MAX_SERVICE_FILE_BYTES, expectedBytes) + 1);
    let bytesRead = 0;
    while (bytesRead < data.length) {
      const n = fsImpl.readSync(fd, data, bytesRead, data.length - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    if (bytesRead > MAX_SERVICE_FILE_BYTES) {
      throw failure('OpenCode service registration file is unsafe or exceeds size limits.', 'state_unavailable');
    }
    if (BigInt(bytesRead) !== openedSize) {
      const changed = new Error('OpenCode service registration file changed during read.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }

    const dirAfter = fsImpl.lstatSync(dir, STAT_OPTIONS);
    if (!dirAfter.isDirectory() || dirAfter.isSymbolicLink()) {
      throw failure('OpenCode service registration directory is unsafe.', 'state_unavailable');
    }
    if (platform !== 'win32' && !sameNode(dirAfter, dirBefore)) {
      const changed = new Error('OpenCode service registration directory changed during read.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }
    checkPosixSafety(dirAfter, 'OpenCode service registration directory', platform);
    const dirRealAfter = fsImpl.realpathSync(dir);
    if (dirRealAfter !== dirRealBefore) {
      const changed = new Error('OpenCode service registration directory changed during read.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }

    const after = fsImpl.lstatSync(filePath, STAT_OPTIONS);
    if (!after.isFile() || after.isSymbolicLink() || !sameEntry(after, opened)) {
      const changed = new Error('OpenCode service registration file changed during read.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }
    const fileRealAfter = fsImpl.realpathSync(filePath);
    if (fileRealAfter !== fileRealBefore || !isContainedInDir(dirRealAfter, fileRealAfter, platform)) {
      const changed = new Error('OpenCode service registration file changed during read.');
      changed.code = 'SERVICE_FILE_CHANGED';
      throw changed;
    }

    let text;
    try {
      text = decodeStrictUtf8(data.subarray(0, bytesRead));
    } catch {
      throw failure('OpenCode service registration file is not valid UTF-8.', 'state_unavailable');
    }
    try {
      value = JSON.parse(text);
    } catch {
      const incomplete = new Error('OpenCode service registration file is malformed or unreadable.');
      incomplete.code = 'SERVICE_JSON_INCOMPLETE';
      incomplete.snapshot = {
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeNs: after.mtimeNs ?? null,
        ctimeNs: after.ctimeNs ?? null,
        mtimeMs: statMtimeMs(after),
        text,
      };
      throw incomplete;
    }
  } finally {
    fsImpl.closeSync(fd);
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw failure('OpenCode service registration file has an invalid format.', 'state_unavailable');
  }
  const origin = validateLoopbackUrl(value.url, { reason: 'state_unavailable' });
  if (!validServicePid(value.pid)) {
    throw failure('OpenCode service registration file contains an invalid PID.', 'state_unavailable');
  }
  if (value.version !== undefined && (typeof value.version !== 'string' || !value.version.trim() || value.version.length > 128)) {
    throw failure('OpenCode service registration file contains an invalid version.', 'state_unavailable');
  }
  if (value.password !== undefined && typeof value.password !== 'string') {
    throw failure('OpenCode service registration file contains invalid credentials.', 'state_unavailable');
  }
  if (value.username !== undefined && (typeof value.username !== 'string' || !value.username.trim())) {
    throw failure('OpenCode service registration file contains an invalid username.', 'state_unavailable');
  }
  const authHeader = basicAuthHeader(value.username ?? 'opencode', value.password ?? '');
  return {
    source,
    channel,
    ...(sortKey !== undefined ? { sortKey } : {}),
    origin,
    authHeader,
    pid: value.pid,
    version: value.version,
    fromDisk: true,
  };
}

function readServiceRegistrationFile(filePath, { source = 'disk', channel = 'default', sortKey, platform = process.platform, fsImpl = fs } = {}) {
  if (!isLocalAbsolutePath(filePath, platform)) {
    throw failure('OpenCode service registration file path must be a local absolute path.', 'state_unavailable');
  }
  const until = performance.now() + SERVICE_FILE_RETRY_MS;
  const jsonState = { lastSnapshot: null, stableSince: 0 };
  for (;;) {
    try {
      return readServiceRegistrationOnce(filePath, { source, channel, sortKey, platform, fsImpl });
    } catch (error) {
      if (error?.code === 'SERVICE_JSON_INCOMPLETE') {
        const jsonUntil = nextJsonRetryUntil(error.snapshot, jsonState, until, performance.now());
        if (jsonUntil !== null && waitForServiceRetry(jsonUntil)) {
          continue;
        }
        throw failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable');
      }
      if (isTransientServiceReadError(error, platform, source) && waitForServiceRetry(until)) {
        continue;
      }
      if (error?.code === 'SERVICE_FILE_CHANGED') {
        throw failure('OpenCode service registration file changed while reading.', 'state_unavailable');
      }
      throw error;
    }
  }
}

async function readServiceRegistrationFileAsync(filePath, { source = 'disk', channel = 'default', sortKey, platform = process.platform, fsImpl = fs, signal } = {}) {
  throwIfStopped(signal);
  if (!isLocalAbsolutePath(filePath, platform)) {
    throw failure('OpenCode service registration file path must be a local absolute path.', 'state_unavailable');
  }
  const until = performance.now() + SERVICE_FILE_RETRY_MS;
  const jsonState = { lastSnapshot: null, stableSince: 0 };
  for (;;) {
    throwIfStopped(signal);
    try {
      return readServiceRegistrationOnce(filePath, { source, channel, sortKey, platform, fsImpl });
    } catch (error) {
      throwIfStopped(signal);
      if (error?.code === 'SERVICE_JSON_INCOMPLETE') {
        const jsonUntil = nextJsonRetryUntil(error.snapshot, jsonState, until, performance.now());
        if (jsonUntil !== null && await waitForServiceRetryAsync(jsonUntil, signal)) {
          continue;
        }
        throw failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable');
      }
      if (isTransientServiceReadError(error, platform, source) && await waitForServiceRetryAsync(until, signal)) {
        continue;
      }
      if (error?.code === 'SERVICE_FILE_CHANGED') {
        throw failure('OpenCode service registration file changed while reading.', 'state_unavailable');
      }
      throw error;
    }
  }
}

function missingObservedDirectory() {
  return {
    retry: true,
    early: {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode state directory disappeared while listing registrations.', 'state_unavailable')],
    },
  };
}

function listStateDirEntries(stateDir, { platform, fsImpl, observed = false }) {
  if (!isLocalAbsolutePath(stateDir, platform)) {
    return {
      early: {
        configured: true,
        registrations: [],
        issues: [failure('OpenCode state directory path must be a local absolute path.', 'state_unavailable')],
      },
    };
  }
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(stateDir, STAT_OPTIONS);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return observed ? missingObservedDirectory() : { early: { configured: false, registrations: [], issues: [] } };
    }
    return {
      early: {
        configured: true,
        registrations: [],
        issues: [failure('OpenCode state directory could not be read.', 'state_unavailable')],
      },
    };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      early: {
        configured: true,
        registrations: [],
        issues: [failure('OpenCode state directory must be a real directory.', 'state_unavailable')],
      },
    };
  }
  try {
    checkPosixSafety(dirStat, 'OpenCode state directory', platform);
  } catch (error) {
    return { early: { configured: true, registrations: [], issues: [error] } };
  }

  let names;
  try {
    names = fsImpl.readdirSync(stateDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return missingObservedDirectory();
    return {
      early: {
        configured: true,
        registrations: [],
        issues: [failure('OpenCode state directory could not be listed.', 'state_unavailable')],
      },
    };
  }

  const ordered = [];
  const siblings = [];
  for (const name of names) {
    const key = platform === 'win32' ? name.toLowerCase() : name;
    if (key === 'service.json') ordered.push({ name, channel: 'default', sortKey: '' });
    else if (CHANNEL_FILE_RE.test(key)) {
      const channel = name.slice('service-'.length, -'.json'.length);
      siblings.push({ name, channel, sortKey: channelSortKey(channel) });
    }
  }
  siblings.sort((a, b) => compareChannelSortKeys(a.sortKey, b.sortKey));
  for (const entry of siblings) {
    ordered.push(entry);
  }
  return { ordered };
}

function discoverFromStateDir(stateDir, { platform = process.platform, fsImpl = fs } = {}) {
  const until = performance.now() + SERVICE_FILE_RETRY_MS;
  let entries = listStateDirEntries(stateDir, { platform, fsImpl });
  while (entries.retry && waitForServiceRetry(until)) {
    entries = listStateDirEntries(stateDir, { platform, fsImpl, observed: true });
  }
  const { early, ordered } = entries;
  if (early) return early;

  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const registrations = [];
  const issues = [];
  for (const entry of ordered) {
    try {
      registrations.push(readServiceRegistrationFile(pathMod.join(stateDir, entry.name), {
        source: 'disk',
        channel: entry.channel,
        sortKey: entry.sortKey,
        platform,
        fsImpl,
      }));
    } catch (error) {
      const issue = error?.reason ? error : failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable');
      issues.push(tagIssueChannel(issue, entry));
    }
  }
  return {
    configured: registrations.length > 0 || issues.length > 0,
    registrations,
    issues,
  };
}

async function discoverFromStateDirAsync(stateDir, { platform = process.platform, fsImpl = fs, signal } = {}) {
  throwIfStopped(signal);
  const until = performance.now() + SERVICE_FILE_RETRY_MS;
  let entries = listStateDirEntries(stateDir, { platform, fsImpl });
  while (entries.retry && await waitForServiceRetryAsync(until, signal)) {
    entries = listStateDirEntries(stateDir, { platform, fsImpl, observed: true });
  }
  const { early, ordered } = entries;
  if (early) return early;

  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const registrations = [];
  const issues = [];
  for (const entry of ordered) {
    throwIfStopped(signal);
    try {
      registrations.push(await readServiceRegistrationFileAsync(pathMod.join(stateDir, entry.name), {
        source: 'disk',
        channel: entry.channel,
        sortKey: entry.sortKey,
        platform,
        fsImpl,
        signal,
      }));
    } catch (error) {
      throwIfStopped(signal);
      if (isStopError(error)) throw error;
      const issue = error?.reason ? error : failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable');
      issues.push(tagIssueChannel(issue, entry));
    }
  }
  return {
    configured: registrations.length > 0 || issues.length > 0,
    registrations,
    issues,
  };
}

function discoverFromServiceFile(filePath, source = 'file', { platform = process.platform, fsImpl = fs } = {}) {
  if (!isLocalAbsolutePath(filePath, platform)) {
    return {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode service registration file path must be a local absolute path.', 'state_unavailable')],
    };
  }
  try {
    const reg = readServiceRegistrationFile(filePath, { source, channel: 'override', platform, fsImpl });
    return { configured: true, registrations: [reg], issues: [] };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { configured: true, registrations: [], issues: [] };
    }
    return {
      configured: true,
      registrations: [],
      issues: [error?.reason ? error : failure('OpenCode service registration file could not be read.', 'state_unavailable')],
    };
  }
}

async function discoverFromServiceFileAsync(filePath, source = 'file', { platform = process.platform, fsImpl = fs, signal } = {}) {
  throwIfStopped(signal);
  if (!isLocalAbsolutePath(filePath, platform)) {
    return {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode service registration file path must be a local absolute path.', 'state_unavailable')],
    };
  }
  try {
    const reg = await readServiceRegistrationFileAsync(filePath, { source, channel: 'override', platform, fsImpl, signal });
    return { configured: true, registrations: [reg], issues: [] };
  } catch (error) {
    throwIfStopped(signal);
    if (error?.code === 'ENOENT') {
      return { configured: true, registrations: [], issues: [] };
    }
    return {
      configured: true,
      registrations: [],
      issues: [error?.reason ? error : failure('OpenCode service registration file could not be read.', 'state_unavailable')],
    };
  }
}

/**
 * Discover OpenCode v2 service registrations in strict priority order:
 * 1. opencode test seam ({ url, serviceFile, stateDir, ... })
 * 2. Explicit MULTI_AGENT_BRIDGE_OPENCODE_URL env override
 * 3. Explicit MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE
 * 4. Default XDG state directory (service.json first, then sibling service-*.json channel files)
 */
export function discoverOpenCodeRegistrations({
  env = process.env,
  homeDir,
  platform = process.platform,
  opencode,
  fallbackToOsHome,
  fsImpl,
} = {}) {
  const effectiveFs = fsImpl ?? opencode?.fs ?? fs;

  // 1. Test seam overrides (url, serviceFile, or stateDir)
  if (opencode && typeof opencode.url === 'string' && opencode.url.length > 0) {
    try {
      const origin = validateLoopbackUrl(opencode.url, { reason: 'invalid_argument' });
      const authHeader = basicAuthHeader(opencode.username ?? 'opencode', opencode.password ?? '');
      return {
        configured: true,
        registrations: [{
          source: 'seam',
          channel: 'override',
          origin,
          authHeader,
          pid: opencode.pid,
          version: opencode.version,
          fromDisk: Boolean(opencode.fromDisk),
        }],
        issues: [],
      };
    } catch (error) {
      return { configured: true, registrations: [], issues: [error] };
    }
  }
  if (opencode && typeof opencode.serviceFile === 'string' && opencode.serviceFile.trim()) {
    return discoverFromServiceFile(opencode.serviceFile.trim(), 'seam', { platform, fsImpl: effectiveFs });
  }
  if (opencode && typeof opencode.stateDir === 'string' && opencode.stateDir.trim()) {
    return discoverFromStateDir(opencode.stateDir.trim(), { platform, fsImpl: effectiveFs });
  }

  // 2. Explicit env URL override
  const envUrl = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform);
  if (envUrl) {
    try {
      const origin = validateLoopbackUrl(envUrl, { reason: 'invalid_argument' });
      const password = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD', platform) ||
        readEnv(env, 'OPENCODE_SERVER_PASSWORD', platform);
      const username = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', platform) || 'opencode';
      const authHeader = basicAuthHeader(username, password);
      return {
        configured: true,
        registrations: [{
          source: 'env',
          channel: 'override',
          origin,
          authHeader,
          pid: undefined,
          version: undefined,
          fromDisk: false,
        }],
        issues: [],
      };
    } catch (error) {
      return { configured: true, registrations: [], issues: [error] };
    }
  }

  // 3. Explicit service file override (never falls through to default state dir)
  const explicitFile = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim();
  if (explicitFile) {
    return discoverFromServiceFile(explicitFile, 'file', { platform, fsImpl: effectiveFs });
  }

  // 4. Default XDG state directory (service.json first, then service-*.json)
  const allowOsFallback = fallbackToOsHome ?? (env === process.env);
  const stateDir = resolveOpenCodeStateDir(env, { homeDir, platform, fallbackToOsHome: allowOsFallback });
  if (!stateDir) return { configured: false, registrations: [], issues: [] };
  return discoverFromStateDir(stateDir, { platform, fsImpl: effectiveFs });
}

/**
 * Non-blocking async variant of discoverOpenCodeRegistrations.
 * Uses timer-based retries instead of Atomics.wait so sharing violations or
 * concurrent service.json rewrites never block the MCP server event loop.
 */
export async function discoverOpenCodeRegistrationsAsync({
  env = process.env,
  homeDir,
  platform = process.platform,
  opencode,
  fallbackToOsHome,
  fsImpl,
  signal,
} = {}) {
  throwIfStopped(signal);
  const effectiveFs = fsImpl ?? opencode?.fs ?? fs;

  if (opencode && typeof opencode.url === 'string' && opencode.url.length > 0) {
    return discoverOpenCodeRegistrations({ env, homeDir, platform, opencode, fallbackToOsHome, fsImpl: effectiveFs });
  }
  if (opencode && typeof opencode.serviceFile === 'string' && opencode.serviceFile.trim()) {
    return discoverFromServiceFileAsync(opencode.serviceFile.trim(), 'seam', { platform, fsImpl: effectiveFs, signal });
  }
  if (opencode && typeof opencode.stateDir === 'string' && opencode.stateDir.trim()) {
    return discoverFromStateDirAsync(opencode.stateDir.trim(), { platform, fsImpl: effectiveFs, signal });
  }

  const envUrl = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform);
  if (envUrl) {
    return discoverOpenCodeRegistrations({ env, homeDir, platform, opencode, fallbackToOsHome, fsImpl: effectiveFs });
  }

  const explicitFile = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim();
  if (explicitFile) {
    return discoverFromServiceFileAsync(explicitFile, 'file', { platform, fsImpl: effectiveFs, signal });
  }

  const allowOsFallback = fallbackToOsHome ?? (env === process.env);
  const stateDir = resolveOpenCodeStateDir(env, { homeDir, platform, fallbackToOsHome: allowOsFallback });
  if (!stateDir) return { configured: false, registrations: [], issues: [] };
  return discoverFromStateDirAsync(stateDir, { platform, fsImpl: effectiveFs, signal });
}

function raceWithSignal(promise, signal, onAbort) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      onAbort?.();
      promise.catch(() => {});
      reject(stopError(signal));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

/**
 * Read a bounded strict-UTF-8 response body from fetch() with abort/timeout cancellation.
 */
export async function readBoundedText(response, maxBytes, signal) {
  if (signal?.aborted) {
    await response.body?.cancel?.().catch(() => {});
    throw stopError(signal);
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    const cancelReader = () => { reader.cancel().catch(() => {}); };
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw stopError(signal);
        }
        const { done, value } = await raceWithSignal(reader.read(), signal, cancelReader);
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = new Error('OpenCode response exceeded size limit.');
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return decodeStrictUtf8(Buffer.concat(chunks, total));
  }
  const arrayBuf = await raceWithSignal(response.arrayBuffer(), signal);
  if (arrayBuf.byteLength > maxBytes) {
    const err = new Error('OpenCode response exceeded size limit.');
    err.code = 'RESPONSE_TOO_LARGE';
    throw err;
  }
  return decodeStrictUtf8(Buffer.from(arrayBuf));
}

function isRedirectFetchError(error) {
  const parts = [error?.message, error?.cause?.message, error?.cause?.code].filter(Boolean).join(' ');
  return /redirect/i.test(parts);
}

function verifiedLoopbackLookup(lookupImpl = dns.lookup) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : (options || {});
    const cb = typeof options === 'function' ? options : callback;
    const check = (err, address, family) => {
      if (err) return cb(err);
      if (opts.all) {
        if (!Array.isArray(address) || address.length === 0 || !address.every(entry => entry && isStrictLoopbackIp(entry.address))) {
          const nonLoopback = failure('OpenCode localhost resolved to a non-loopback address.', 'route_unverified', { deliveryUnknown: false });
          nonLoopback.code = 'OPENCODE_NON_LOOPBACK';
          return cb(nonLoopback);
        }
        return cb(null, address);
      }
      if (!isStrictLoopbackIp(address)) {
        const nonLoopback = failure('OpenCode localhost resolved to a non-loopback address.', 'route_unverified', { deliveryUnknown: false });
        nonLoopback.code = 'OPENCODE_NON_LOOPBACK';
        return cb(nonLoopback);
      }
      return cb(null, address, family);
    };
    lookupImpl(hostname, opts, check);
  };
}

export function parseLoopbackRequestUrl(url) {
  if (typeof url !== 'string' || !url || url !== url.trim() || /[\r\n\0]/.test(url)) {
    throw failure('OpenCode request URL is invalid.', 'invalid_argument', { deliveryUnknown: false });
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw failure('OpenCode request URL is invalid.', 'invalid_argument', { deliveryUnknown: false });
  }
  const match = LOOPBACK_REQUEST_PREFIX_RE.exec(url);
  const rawHost = parsed.hostname.toLowerCase();
  const port = match ? Number.parseInt(match[2], 10) : NaN;
  const parsedPortMatches = parsed.port === '' ? port === 80 : parsed.port === String(port);
  if (
    !match ||
    parsed.protocol !== 'http:' ||
    !ALLOWED_LOOPBACK_HOSTS.has(rawHost) ||
    !Number.isInteger(port) || port < 1 || port > 65535 ||
    !parsedPortMatches ||
    parsed.username !== '' || parsed.password !== ''
  ) {
    throw failure('OpenCode request URL must target a loopback http:// endpoint.', 'invalid_argument', { deliveryUnknown: false });
  }
  return {
    host: rawHost === '[::1]' ? '::1' : rawHost,
    port,
    reqPath: `${parsed.pathname || '/'}${parsed.search || ''}`,
  };
}

function resolveStoppedError(signal) {
  if (signal?.aborted) return stopError(signal);
  try {
    throwIfStopped(signal);
  } catch (error) {
    return error;
  }
  return stopError(signal);
}

export function isStopError(error) {
  return error?.code === 'BRIDGE_DEADLINE' ||
    error?.code === 'BRIDGE_OUTPUT_BUSY' ||
    error?.code === 'ATTEMPT_TIMEOUT' ||
    isCancelledError(error);
}

export function preDispatchStopError(error) {
  const reason = error?.reason === 'deadline' || error?.reason === 'cancelled' || error?.reason === 'server_busy'
    ? error.reason
    : (error?.code === 'BRIDGE_OUTPUT_BUSY'
      ? 'server_busy'
      : (error?.code === 'BRIDGE_DEADLINE' || error?.code === 'ATTEMPT_TIMEOUT' ? 'deadline' : 'cancelled'));
  if (error instanceof Error && error.reason === reason && error.deliveryUnknown === false) {
    return error;
  }
  if (error?.code === 'BRIDGE_OUTPUT_BUSY' || !(error instanceof Error) || Object.isFrozen(error)) {
    const clone = Object.assign(new Error(error?.message || 'Bridge request stopped.'), error, {
      deliveryUnknown: false,
      reason,
    });
    if (error?.name && error.name !== 'Error') clone.name = error.name;
    return clone;
  }
  return Object.assign(error, { deliveryUnknown: false, reason });
}

/**
 * Execute one bounded loopback HTTP request AND read its bounded strict-UTF-8 response body
 * under a single timeout and AbortSignal lifecycle.
 * Uses node:http (agent: false) by default so HTTP_PROXY / NODE_USE_ENV_PROXY are bypassed,
 * 3xx redirects are never followed, and localhost DNS is verified strictly loopback before connect.
 * Only uses fetchImpl when explicitly injected by tests.
 */
export async function requestBounded(url, {
  method = 'GET',
  headers = {},
  body,
  maxBytes = MAX_INFO_RESPONSE_BYTES,
  shouldReadBody = status => status >= 200 && status < 300,
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  env = process.env,
  fetchImpl = null,
  lookupImpl = dns.lookup,
  pinnedAddress,
} = {}) {
  try {
    throwIfStopped(signal);
  } catch (error) {
    throw preDispatchStopError(error);
  }
  assertSafeNodeDebug(env);
  const { host, port, reqPath } = parseLoopbackRequestUrl(url);
  if (pinnedAddress !== undefined && (host !== 'localhost' || !isStrictLoopbackIp(pinnedAddress))) {
    throw failure('Invalid OpenCode service address.', 'route_unverified', { deliveryUnknown: false });
  }
  const rem = remainingMs(signal);
  const budget = Math.min(timeoutMs, rem);
  if (!(budget >= 1)) {
    throw preDispatchStopError(
      signal?.aborted || rem <= 0
        ? resolveStoppedError(signal)
        : new CallDeadlineError(signal),
    );
  }
  const deadlineBinds = Number.isFinite(rem) && rem <= timeoutMs;
  const localTimeoutMs = !deadlineBinds && Number.isFinite(timeoutMs) ? Math.max(1, Math.ceil(timeoutMs)) : null;
  const waitMs = Number.isFinite(budget) ? Math.max(1, Math.ceil(budget)) : undefined;
  const isMutating = method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD';

  return diagSpan({
    comp: 'opencode',
    phase: 'http_req',
    transport: 'http',
    ...(waitMs !== undefined ? { budget_ms: waitMs } : {}),
  }, async span => {
    // Test seam path: injected fetchImpl still shares one unified timeout/abort across headers + body read.
    if (typeof fetchImpl === 'function') {
      if (signal?.aborted || remainingMs(signal) <= 0) {
        const stopped = preDispatchStopError(resolveStoppedError(signal));
        span.annotate({
          wrote: false,
          ...(stopped?.code === 'BRIDGE_DEADLINE' ? { detail: 'opencode_http_timeout' } : {}),
        });
        throw stopped;
      }
      const controller = new AbortController();
      const onParentAbort = () => controller.abort(signal?.aborted ? signal.reason : resolveStoppedError(signal));
      signal?.addEventListener('abort', onParentAbort, { once: true });
      if (signal?.aborted) onParentAbort();
      const timer = localTimeoutMs === null ? null : setTimeout(() => {
        if (signal?.aborted || remainingMs(signal) <= 0) {
          controller.abort(resolveStoppedError(signal));
          return;
        }
        controller.abort(PROBE_TIMEOUT_SENTINEL);
      }, localTimeoutMs);
      timer?.unref?.();
      try {
        const response = await fetchImpl(url, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: 'error',
          signal: controller.signal,
        });
        const status = response.status;
        if (status >= 300 && status < 400) {
          await response.body?.cancel?.().catch(() => {});
          span.annotate({ http_status: status });
          const redirectError = new Error('OpenCode HTTP redirect refused.');
          redirectError.code = 'OPENCODE_REDIRECT';
          throw redirectError;
        }
        if (!shouldReadBody(status)) {
          await response.body?.cancel?.().catch(() => {});
          span.annotate({
            http_status: status,
            wrote: isMutating,
            ...(status >= 400 ? { ok: false, lvl: status >= 500 ? 'error' : 'warn', detail: 'opencode_http_error' } : {}),
          });
          return { status, text: '' };
        }
        const text = await readBoundedText(response, maxBytes, controller.signal);
        span.annotate({
          http_status: status,
          wrote: isMutating,
          ...(status >= 400 ? { ok: false, lvl: status >= 500 ? 'error' : 'warn', detail: 'opencode_http_error' } : {}),
        });
        return { status, text };
      } catch (error) {
        if (signal?.aborted || remainingMs(signal) <= 0) {
          const stopped = resolveStoppedError(signal);
          span.annotate({
            wrote: isMutating,
            ...(stopped?.code === 'BRIDGE_DEADLINE' ? { detail: 'opencode_http_timeout' } : {}),
          });
          throw stopped;
        }
        if (controller.signal.aborted && controller.signal.reason === PROBE_TIMEOUT_SENTINEL) {
          span.annotate({ wrote: isMutating, err_code: 'OPENCODE_TIMEOUT', detail: 'opencode_http_timeout' });
          const timeoutError = new Error('OpenCode request timed out.');
          timeoutError.code = 'OPENCODE_TIMEOUT';
          throw timeoutError;
        }
        if (error?.code === 'OPENCODE_REDIRECT' || isRedirectFetchError(error)) {
          span.annotate({ wrote: isMutating, err_code: 'OPENCODE_REDIRECT', detail: 'opencode_redirect' });
          const redirectError = new Error('OpenCode HTTP redirect refused.');
          redirectError.code = 'OPENCODE_REDIRECT';
          redirectError.deliveryUnknown = isMutating;
          throw redirectError;
        }
        if (error?.code === 'OPENCODE_NON_LOOPBACK') {
          span.annotate({ wrote: false, err_code: 'OPENCODE_NON_LOOPBACK', detail: 'opencode_non_loopback' });
        } else if (error?.code === 'RESPONSE_TOO_LARGE' || error?.code === 'INVALID_UTF8') {
          span.annotate({ wrote: isMutating, err_code: error.code, detail: 'opencode_http_error' });
        } else {
          span.annotate({
            wrote: isMutating && error?.deliveryUnknown !== false,
            ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
            detail: 'opencode_connect_error',
          });
        }
        throw error;
      } finally {
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    }

    // Default production path: direct node:http transport bypassing all environment proxies and redirects.
    const bodyBuf = body !== undefined
      ? (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'))
      : undefined;
    const reqHeaders = { ...headers, Connection: 'close' };
    // Keep the registered HTTP authority while connecting to the exact socket peer verified by /api/info.
    if (pinnedAddress) reqHeaders.Host = port === 80 ? host : `${host}:${port}`;
    if (bodyBuf !== undefined && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = bodyBuf.byteLength;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let connected = false;
      let connectedAddress;
      let activeRes = null;
      let req = null;
      let timer = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          try { activeRes?.destroy(); } catch {}
          try { req?.destroy(); } catch {}
          // With agent:false a pending connect, including DNS, cannot have sent the buffered POST.
          if (isMutating && !connected && error.deliveryUnknown !== false) {
            return reject(failure('OpenCode local service could not be reached.', 'route_unavailable', {
              deliveryUnknown: false,
              ...(error.code === 'OPENCODE_TIMEOUT' ? { code: error.code } : {}),
            }));
          }
          reject(error);
        } else {
          resolve(value);
        }
      };

      const stop = () => {
        const err = resolveStoppedError(signal);
        return connected ? err : preDispatchStopError(err);
      };

      const onAbort = () => {
        const stopped = stop();
        span.annotate({
          wrote: isMutating && connected,
          ...(stopped?.code === 'BRIDGE_DEADLINE' ? { detail: 'opencode_http_timeout' } : {}),
        });
        finish(stopped);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();

      if (localTimeoutMs !== null) {
        timer = setTimeout(() => {
          if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
          span.annotate({ wrote: isMutating && connected, err_code: 'OPENCODE_TIMEOUT', detail: 'opencode_http_timeout' });
          const timeoutError = new Error('OpenCode request timed out.');
          timeoutError.code = 'OPENCODE_TIMEOUT';
          finish(timeoutError);
        }, localTimeoutMs);
        timer.unref?.();
      }

      try {
        req = http.request({
          agent: false,
          host: pinnedAddress ?? host,
          port,
          method,
          path: reqPath,
          headers: reqHeaders,
          lookup: verifiedLoopbackLookup(lookupImpl),
        }, res => {
          connected = true;
          activeRes = res;
          const address = res.socket?.remoteAddress ?? connectedAddress;
          if (host === 'localhost' && (!isStrictLoopbackIp(address) || (pinnedAddress && address !== pinnedAddress))) {
            const error = failure('OpenCode localhost connection could not be verified.', 'route_unverified', { deliveryUnknown: isMutating });
            error.code = 'OPENCODE_NON_LOOPBACK';
            finish(error);
            return;
          }
          const status = res.statusCode ?? 0;
          span.annotate({ http_status: status });
          res.on('error', err => {
            if (settled) return;
            if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
            span.annotate({
              wrote: isMutating,
              ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
              detail: 'opencode_connect_error',
            });
            finish(err);
          });
          if (settled) {
            res.destroy();
            return;
          }
          if (status >= 300 && status < 400) {
            span.annotate({ wrote: isMutating, err_code: 'OPENCODE_REDIRECT', detail: 'opencode_redirect' });
            const redirectError = new Error('OpenCode HTTP redirect refused.');
            redirectError.code = 'OPENCODE_REDIRECT';
            redirectError.deliveryUnknown = isMutating;
            finish(redirectError);
            return;
          }
          if (!shouldReadBody(status)) {
            res.destroy();
            req.destroy();
            span.annotate({
              wrote: isMutating,
              ...(status >= 400 ? { ok: false, lvl: status >= 500 ? 'error' : 'warn', detail: 'opencode_http_error' } : {}),
            });
            finish(null, { status, text: '' });
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > maxBytes) {
              span.annotate({ wrote: isMutating, err_code: 'RESPONSE_TOO_LARGE', detail: 'opencode_http_error' });
              const err = new Error('OpenCode response exceeded size limit.');
              err.code = 'RESPONSE_TOO_LARGE';
              finish(err);
              return;
            }
            chunks.push(buf);
          });
          res.on('close', () => {
            if (settled || res.complete) return;
            if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
            span.annotate({ wrote: isMutating, err_code: 'OPENCODE_STREAM_CLOSED', detail: 'opencode_connect_error' });
            const err = new Error('OpenCode response stream closed unexpectedly.');
            err.code = 'OPENCODE_STREAM_CLOSED';
            finish(err);
          });
          res.on('end', () => {
            if (settled) return;
            if (!res.complete) {
              if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
              span.annotate({ wrote: isMutating, err_code: 'OPENCODE_STREAM_CLOSED', detail: 'opencode_connect_error' });
              const err = new Error('OpenCode response stream closed unexpectedly.');
              err.code = 'OPENCODE_STREAM_CLOSED';
              return finish(err);
            }
            try {
              const text = decodeStrictUtf8(Buffer.concat(chunks, total));
              span.annotate({
                wrote: isMutating,
                ...(status >= 400 ? { ok: false, lvl: status >= 500 ? 'error' : 'warn', detail: 'opencode_http_error' } : {}),
              });
              finish(null, { status, text, ...(host === 'localhost' ? { address } : {}) });
            } catch (err) {
              span.annotate({
                wrote: isMutating,
                ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
                detail: 'opencode_http_error',
              });
              finish(err);
            }
          });
        });
      } catch (error) {
        if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
        span.annotate({
          wrote: false,
          ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
          detail: 'opencode_connect_error',
        });
        return finish(error);
      }

      req.on('socket', socket => {
        const verifySocket = () => {
          if (settled) return;
          connectedAddress = socket.remoteAddress;
          if (socket.remoteAddress && !isStrictLoopbackIp(socket.remoteAddress)) {
            span.annotate({ wrote: false, err_code: 'OPENCODE_NON_LOOPBACK', detail: 'opencode_non_loopback' });
            const nonLoopback = failure('OpenCode connection resolved to a non-loopback address.', 'route_unverified', { deliveryUnknown: false });
            nonLoopback.code = 'OPENCODE_NON_LOOPBACK';
            finish(nonLoopback);
          }
        };
        if (socket.remoteAddress) {
          connected = true;
          verifySocket();
        } else {
          socket.once('connect', () => {
            connected = true;
            verifySocket();
          });
        }
      });

      req.on('error', error => {
        if (settled) return;
        if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
        const errCode = typeof error?.code === 'string' ? error.code : undefined;
        const rawTe = activeRes?.headers?.['transfer-encoding'];
        const teValue = Array.isArray(rawTe) ? rawTe.join(',') : (typeof rawTe === 'string' ? rawTe : '');
        const hasExplicitFraming = Boolean(activeRes && (
          method.toUpperCase() === 'HEAD' ||
          activeRes.statusCode === 204 ||
          activeRes.statusCode === 304 ||
          activeRes.headers?.['content-length'] !== undefined ||
          /(?:^|,)\s*chunked\s*$/i.test(teValue)
        ));
        if (hasExplicitFraming && (errCode === 'EPIPE' || errCode === 'ECONNRESET')) return;
        if (errCode === 'OPENCODE_NON_LOOPBACK') {
          span.annotate({ wrote: false, err_code: 'OPENCODE_NON_LOOPBACK', detail: 'opencode_non_loopback' });
          return finish(error);
        }
        if (!connected && isPreConnectUnreachableError(error)) {
          span.annotate({ wrote: false, ...(errCode ? { err_code: errCode } : {}), detail: 'opencode_connect_error' });
          return finish(failure('OpenCode local service is unreachable.', 'route_unavailable', { deliveryUnknown: false }));
        }
        span.annotate({ wrote: isMutating && connected, ...(errCode ? { err_code: errCode } : {}), detail: 'opencode_connect_error' });
        finish(error);
      });

      try {
        if (bodyBuf !== undefined) req.end(bodyBuf);
        else req.end();
      } catch (error) {
        if (signal?.aborted || remainingMs(signal) <= 0) return onAbort();
        span.annotate({
          wrote: isMutating && connected,
          ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
          detail: 'opencode_connect_error',
        });
        finish(error);
      }
    });
  });
}

/**
 * Legacy helper retained for direct callers/tests; delegates to requestBounded with a Response-like shape.
 */
export async function fetchBounded(url, {
  method = 'GET',
  headers = {},
  body,
  maxBytes = MAX_INFO_RESPONSE_BYTES,
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  env = process.env,
  fetchImpl = null,
  lookupImpl = dns.lookup,
} = {}) {
  const { status, text } = await requestBounded(url, {
    method,
    headers,
    body,
    maxBytes,
    shouldReadBody: () => true,
    signal,
    timeoutMs,
    env,
    fetchImpl,
    lookupImpl,
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return text; },
    async arrayBuffer() { return Buffer.from(text, 'utf8'); },
  };
}

async function probeOneRegistration(reg, {
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  env = process.env,
  fetchImpl = null,
  lookupImpl = dns.lookup,
  isAlive = processAlive,
  pinnedAddress,
} = {}) {
  throwIfStopped(signal);
  if ((reg.fromDisk || reg.pid !== undefined) && (!validServicePid(reg.pid) || !isAlive(reg.pid))) {
    return {
      reachable: false,
      deadPid: validServicePid(reg.pid),
      reason: 'route_unavailable',
      detail: 'OpenCode local service registration refers to a process that is no longer running.',
      deliveryUnknown: false,
    };
  }
  const headers = { Accept: 'application/json' };
  if (reg.authHeader) headers.Authorization = reg.authHeader;
  let response;
  try {
    response = await requestBounded(`${reg.origin}/api/info`, {
      method: 'GET',
      pinnedAddress,
      headers,
      maxBytes: MAX_INFO_RESPONSE_BYTES,
      shouldReadBody: status => status === 200,
      signal,
      timeoutMs,
      env,
      fetchImpl,
      lookupImpl,
    });
  } catch (error) {
    throwIfStopped(signal);
    if (isStopError(error)) throw error;
    if (error?.reason === 'access_denied') {
      return { reachable: false, reason: 'access_denied', detail: error.message, deliveryUnknown: false };
    }
    if (error?.code === 'OPENCODE_TIMEOUT') {
      return { reachable: false, reason: 'route_unverified', detail: 'OpenCode local service did not respond in time.', liveServiceError: true };
    }
    if (error?.code === 'OPENCODE_REDIRECT') {
      return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service attempted an HTTP redirect, which is refused.', liveServiceError: true };
    }
    if (error?.code === 'OPENCODE_NON_LOOPBACK') {
      return { reachable: false, reason: 'route_unverified', detail: 'OpenCode localhost resolved to a non-loopback address.', deliveryUnknown: false };
    }
    if (error?.code === 'RESPONSE_TOO_LARGE' || error?.code === 'INVALID_UTF8') {
      return {
        reachable: false,
        reason: 'protocol_incompatible',
        detail: 'OpenCode service returned an unreadable /api/info payload. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
        liveServiceError: true,
      };
    }
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service is unreachable.' };
  }

  if (response.status >= 300 && response.status < 400) {
    return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service attempted an HTTP redirect, which is refused.', liveServiceError: true };
  }
  if (response.status === 404) {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode v1 or an incompatible server responded on this address. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
      liveServiceError: true,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service rejected authentication credentials.', liveServiceError: true };
  }
  if (response.status === 503) {
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode service is still starting; retry shortly.', liveServiceError: true };
  }
  if (response.status !== 200) {
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service returned an error.', liveServiceError: true };
  }

  let body;
  try {
    body = JSON.parse(response.text);
  } catch {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode service returned an unreadable /api/info payload. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
      liveServiceError: true,
    };
  }

  const info = body && typeof body === 'object' && !Array.isArray(body) &&
    body.data && typeof body.data === 'object' && !Array.isArray(body.data) && typeof body.version !== 'string'
    ? body.data
    : body;

  if (
    !info || typeof info !== 'object' || Array.isArray(info) ||
    typeof info.version !== 'string' || !info.version.trim() ||
    !validServicePid(info.pid)
  ) {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode service returned an incompatible /api/info payload. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
      liveServiceError: true,
    };
  }

  // When discovered from service.json (or given expected pid/version), verify identity matches.
  if ((reg.fromDisk || reg.pid !== undefined) && info.pid !== reg.pid) {
    return {
      reachable: false,
      reason: 'route_unverified',
      detail: 'OpenCode service PID did not match its registration file.',
      diagDetail: 'opencode_info_mismatch',
      liveServiceError: true,
    };
  }
  if (typeof reg.version === 'string' && info.version !== reg.version) {
    return {
      reachable: false,
      reason: 'route_unverified',
      detail: 'OpenCode service version did not match its registration file.',
      diagDetail: 'opencode_info_mismatch',
      liveServiceError: true,
    };
  }

  // Some OpenCode builds report "unknown". Refuse a positively identified legacy server.
  if (/^v?[01](?:[.+-]|$)/i.test(info.version.trim())) {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'An older OpenCode server responded on this address. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
      liveServiceError: true,
    };
  }
  return {
    reachable: true,
    address: response.address,
    version: sanitizeSingleLine(info.version, 64, 'unknown'),
    pid: info.pid,
    source: reg.source,
    channel: reg.channel,
    ...(reg.sortKey !== undefined ? { sortKey: reg.sortKey } : {}),
  };
}

const FAILURE_PRIORITY = {
  access_denied: 6,
  protocol_incompatible: 5,
  state_unavailable: 4,
  invalid_argument: 4,
  route_unverified: 3,
  route_unavailable: 1,
};

function selectWorstFailure(failures) {
  let best = failures[0];
  for (const item of failures.slice(1)) {
    const itemPrio = FAILURE_PRIORITY[item.reason] ?? 0;
    const bestPrio = FAILURE_PRIORITY[best.reason] ?? 0;
    if (itemPrio > bestPrio || (itemPrio === bestPrio && item.liveServiceError && !best.liveServiceError)) {
      best = item;
    }
  }
  return best;
}

/**
 * Probe the local OpenCode v2 service without exposing credentials or file paths.
 */
export async function probeOpenCodeService({
  env = process.env,
  signal,
  opencode,
  homeDir,
  platform = process.platform,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (opencode?.probe) {
    return opencode.probe({ signal });
  }
  try {
    assertSafeNodeDebug(env);
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      reason: 'access_denied',
      detail: error.message,
    };
  }
  const effectiveFetch = fetchImpl ?? opencode?.fetch ?? null;
  const effectiveLookup = lookupImpl ?? opencode?.lookup ?? dns.lookup;
  const effectiveIsAlive = isAlive ?? opencode?.isAlive ?? processAlive;
  const discovered = await discoverOpenCodeRegistrationsAsync({
    env,
    homeDir,
    platform,
    opencode,
    fallbackToOsHome,
    fsImpl,
    signal,
  });

  const failures = discovered.issues.map(err => ({
    reason: err?.reason ?? 'state_unavailable',
    detail: err?.message ?? 'OpenCode service registration file is invalid.',
  }));

  for (const reg of discovered.registrations) {
    const result = await probeOneRegistration(reg, {
      signal,
      timeoutMs,
      env,
      fetchImpl: effectiveFetch,
      lookupImpl: effectiveLookup,
      isAlive: effectiveIsAlive,
    });
    if (result.reachable) {
      // The service controls this field. Only a numeric version belongs in public diagnostics.
      const version = /^v?(\d+\.\d+(?:\.\d+)?)(?:[-+].*)?$/i.exec(result.version)?.[1] ?? 'unknown';
      return {
        configured: true,
        reachable: true,
        version,
        pid: result.pid,
        source: result.source,
        channel: result.channel,
        detail: version === 'unknown'
          ? 'OpenCode local service is reachable. Its version is unknown.'
          : `OpenCode v2 local service (v${version}) is reachable and verified.`,
      };
    }
    failures.push({
      reason: result.reason,
      detail: result.detail,
      ...(result.liveServiceError ? { liveServiceError: true } : {}),
    });
  }

  if (failures.length > 0) {
    const worst = selectWorstFailure(failures);
    return {
      configured: true,
      reachable: false,
      reason: worst.reason,
      detail: worst.detail,
    };
  }

  return {
    configured: discovered.configured,
    reachable: false,
    reason: 'route_unavailable',
    detail: 'No OpenCode v2 local service registration was found. Start OpenCode v2 (without --standalone).',
  };
}

/**
 * Resolve a live, verified OpenCode v2 service endpoint for internal HTTP requests.
 * Returns internal connection credentials (authHeader) that callers must never log or expose.
 * With readSession, return its result from the first verified service that has the exact session.
 */
export async function resolveLiveOpenCodeService({
  env = process.env,
  signal,
  opencode,
  readSession,
  discovery,
  expectedService,
  homeDir,
  platform = process.platform,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  assertSafeNodeDebug(env);
  const effectiveFetch = fetchImpl ?? opencode?.fetch ?? null;
  const effectiveLookup = lookupImpl ?? opencode?.lookup ?? dns.lookup;
  const effectiveIsAlive = isAlive ?? opencode?.isAlive ?? processAlive;

  return diagSpan({
    comp: 'opencode',
    phase: 'service_discover',
  }, async span => {
    const discovered = discovery ?? await discoverOpenCodeRegistrationsAsync({
      env,
      homeDir,
      platform,
      opencode,
      fallbackToOsHome,
      fsImpl,
      signal,
    });

    const relevantIssues = expectedService
      ? (discovered.issues ?? []).filter(err => {
          const scope = err?.[ISSUE_CHANNEL];
          if (!scope) return true;
          if (expectedService.source && expectedService.source !== 'disk') return false;
          if (expectedService.channel && scope.channel !== expectedService.channel) return false;
          if (expectedService.sortKey !== undefined && scope.sortKey !== expectedService.sortKey) return false;
          return true;
        })
      : (discovered.issues ?? []);

    const failures = relevantIssues.map(err => ({
      reason: err?.reason ?? 'state_unavailable',
      detail: err?.message ?? 'OpenCode service registration file is invalid.',
    }));

    let sessionMiss;
    for (const reg of discovered.registrations) {
      // Recheck the endpoint chosen before ledger reservation. Never dispatch to a fallback.
      if (expectedService && (reg.origin !== expectedService.origin ||
        (expectedService.source && reg.source !== expectedService.source) ||
        (expectedService.channel && reg.channel !== expectedService.channel) ||
        (expectedService.sortKey !== undefined && reg.sortKey !== expectedService.sortKey) ||
        (expectedService.pid !== undefined && reg.pid !== undefined && reg.pid !== expectedService.pid))) continue;
      const result = await probeOneRegistration(reg, {
        pinnedAddress: expectedService?.address,
        signal,
        timeoutMs,
        env,
        fetchImpl: effectiveFetch,
        lookupImpl: effectiveLookup,
        isAlive: effectiveIsAlive,
      });
      if (result.reachable) {
        if (expectedService && (result.pid !== expectedService.pid || result.version !== expectedService.version)) continue;
        const service = {
          origin: reg.origin,
          address: result.address,
          authHeader: reg.authHeader,
          version: result.version,
          pid: result.pid,
          source: result.source,
          channel: result.channel,
          ...(reg.sortKey !== undefined ? { sortKey: reg.sortKey } : {}),
          fetchImpl: effectiveFetch,
          lookupImpl: effectiveLookup,
        };
        if (!readSession) return service;
        try {
          return await readSession(service);
        } catch (error) {
          throwIfStopped(signal);
          if (isStopError(error)) throw error;
          if (error?.reason === 'access_denied') throw error;
          if (error?.reason === 'target_unavailable') {
            sessionMiss = error;
            continue;
          }
          failures.push({
            reason: error?.reason ?? 'route_unavailable',
            detail: error?.message ?? 'OpenCode local service returned an error.',
            ...(error?.deliveryUnknown !== undefined ? { deliveryUnknown: error.deliveryUnknown } : {}),
            ...(error?.liveServiceError ? { liveServiceError: true } : {}),
          });
          continue;
        }
      }
      if (readSession && result.deadPid) continue;
      failures.push({
        reason: result.reason,
        detail: result.detail,
        ...(result.diagDetail ? { diagDetail: result.diagDetail } : {}),
        ...(result.deliveryUnknown !== undefined ? { deliveryUnknown: result.deliveryUnknown } : {}),
        ...(result.liveServiceError ? { liveServiceError: true } : {}),
      });
    }

    if (failures.length > 0) {
      const worst = selectWorstFailure(failures);
      if (worst.diagDetail) span.annotate({ detail: worst.diagDetail });
      else if (worst.reason === 'route_unavailable' && !worst.liveServiceError) span.annotate({ detail: 'opencode_service_missing' });
      throw failure(worst.detail, worst.reason, {
        ...(worst.deliveryUnknown !== undefined ? { deliveryUnknown: worst.deliveryUnknown } : {}),
        ...(worst.liveServiceError ? { liveServiceError: true } : {}),
      });
    }

    if (sessionMiss) throw sessionMiss;
    if (expectedService) {
      throw failure('The OpenCode service changed after session verification. Retry with the same message ID.',
        'route_unverified', { deliveryUnknown: false, serviceChanged: true });
    }
    span.annotate({ detail: 'opencode_service_missing' });
    throw failure(
      'No OpenCode v2 local service registration was found. Start OpenCode v2 (without --standalone).',
      'route_unavailable',
    );
  });
}
