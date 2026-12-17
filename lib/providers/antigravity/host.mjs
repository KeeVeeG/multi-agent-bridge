// Ephemeral TLS 1.2 PSK local host server and dual-mode client for Antigravity.
// ANTIGRAVITY_CSRF_TOKEN and ANTIGRAVITY_LS_ADDRESS are held in memory only and NEVER persisted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeWrite, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { annotateDiag, currentTraceId, diagSpan, hashRef, runOutsideDiagContext, runWithDiagContext } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { REASONS, failure } from '../../outcome.mjs';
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
  validateLoopbackAddress,
} from './client.mjs';

const runtimeVersion = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const VERSION_TOKEN_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const validVersion = value => (typeof value === 'string' && VERSION_TOKEN_RE.test(value) ? value : null);
const hostRuntimeVersion = validVersion(runtimeVersion.split('+')[0]) ?? runtimeVersion;
const MAX_BG_BATCHES_PER_CYCLE = 40;
const HOST_FILE = 'antigravity-host.json';
const MAX_HOST_BYTES = 16_384;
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

function computeLsKey(lsAddress, csrfToken) {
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
  return [...groups.values()];
}

function parseUpdatedAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  return Date.parse(value);
}

function mergeConversation(merged, conv) {
  if (!conv || typeof conv.conversation_id !== 'string') return;
  const existing = merged.get(conv.conversation_id);
  if (!existing) {
    merged.set(conv.conversation_id, conv);
    return;
  }
  const incomingMs = parseUpdatedAtMs(conv.updated_at);
  const existingMs = parseUpdatedAtMs(existing.updated_at);
  if (Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs > existingMs)) {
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
  let observedFile = false;
  const checks = {
    found: () => { observedFile = true; },
    validate: validateRegistry,
    invalid(phase) {
      if (phase === 'open') return hostChanged('Antigravity host registry changed while opening it.');
      if (phase === 'read') return hostChanged('Antigravity host registry changed while reading it.');
      return failure({
        entry: 'Antigravity host registry entry must be a bounded regular file.',
        size: 'Antigravity host registry exceeds its size limit.',
        json: 'Invalid Antigravity host registry JSON.',
      }[phase], 'state_unavailable');
    },
  };
  const read = () => {
    throwIfStopped(signal);
    try {
      return readBoundedJson(file, MAX_HOST_BYTES, checks);
    } catch (error) {
      const changed = error.code === 'HOST_CHANGED' || (error.code === 'ENOENT' && observedFile);
      if (changed || isWindowsSharingError(error)) {
        if (signal && performance.now() < until) {
          return delay(10, undefined, { signal }).then(read, e => { throwIfStopped(signal); throw e; });
        }
        if (!signal && (changed ? retryChanged(until) : waitForSharingRetry(error, until))) return read();
      }
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  return read();
}

export async function getAntigravityHosts({ stateDir, signal } = {}) {
  const raw = await readRawHosts({ stateDir, signal });
  return raw
    .filter(host => processAlive(host.pid))
    .sort((left, right) => right.publishedAt - left.publishedAt);
}

export async function findLiveAntigravityHostForLs({ stateDir, lsAddress, csrfToken, signal, timeoutMs = 6000 } = {}) {
  throwIfStopped(signal);
  const { address } = validateLoopbackAddress(lsAddress);
  if (typeof csrfToken !== 'string' || !csrfToken.trim() || /[\r\n\0]/.test(csrfToken)) {
    throw failure('Antigravity CSRF token is missing or invalid.', 'invalid_argument');
  }
  const lsKey = computeLsKey(address, csrfToken);
  const hosts = await getAntigravityHosts({ stateDir, signal });
  for (const host of hosts) {
    if (host.lsKey !== lsKey) continue;
    try {
      const health = await requestAntigravityHost(host, '/health', {}, { signal, timeoutMs });
      if (health?.ok === true && health.lsReachable === true) {
        return { ...host, version: validVersion(health.version) };
      }
    } catch {
      throwIfStopped(signal);
    }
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
} = {}) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied');
  }
  const parsedAddr = validateLoopbackAddress(lsAddress);
  if (typeof csrfToken !== 'string' || !csrfToken.trim() || /[\r\n\0]/.test(csrfToken)) {
    throw failure('Antigravity CSRF token is missing or invalid.', 'invalid_argument');
  }

  const generation = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex');
  const pskKey = Buffer.from(token, 'hex');
  const sockets = new Set();
  const resolveBinary = () => binary ?? resolveAntigravityExecutable({ env });
  const { directory, file } = registryPaths(stateDir);

  const server = https.createServer({
    ...TLS_TRANSPORT,
    handshakeTimeout: 2000,
    pskCallback: (_socket, identity) => (identity === generation ? pskKey : null),
  });
  server.maxConnections = 32;
  server.headersTimeout = 5000;
  server.requestTimeout = 50_000;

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
    }).catch(() => null).finally(() => {
      activeListControllers.delete(controller);
      if (warmupController === controller) warmupController = null;
      if (backgroundIndex && !closed && listState.boundConversationsDir && (lastMetrics?.hasMoreUncached || lastMetrics === null)) {
        scheduleBackgroundIndex(250, { resetCycle: true });
      }
    });
  };

  function coalescedList(limit, callerSignal, budgetMs) {
    throwIfStopped(callerSignal);
    if (closed) throw failure('Antigravity host is closing.', 'route_unavailable');
    const effectiveBudget = budgetMs ?? 15_000;
    // Reuse an in-flight LS list operation when it already covers `limit` and `effectiveBudget` so
    // overlapping panel polls and list_conversations calls do not queue up on the LS or inherit a shorter timeout.
    let entry = inFlightList && inFlightList.limit >= limit && inFlightList.budgetMs >= effectiveBudget
      ? inFlightList
      : null;
    const coalesced = Boolean(entry);
    if (!entry) {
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
        try {
          await checkLsHealth(reqController.signal, 4500);
          lsReachable = true;
        } catch {
          lsReachable = false;
        }
        annotateDiag({ http_status: 200, ok: true });
        return sendJson(res, 200, { ok: true, pid: process.pid, version: hostRuntimeVersion, binaryAvailable, lsReachable });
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
        });
        if (!record.isSubagent) listState.recordKnownRoot(record.conversation_id);
        const { isSubagent: _isSubagent, ...publicRecord } = record;
        annotateDiag({ http_status: 200, ok: true });
        return sendJson(res, 200, { ok: true, result: { ...publicRecord, archived: false } });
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
          const sent = await diagSpan({
            comp: 'ag_host',
            phase: 'cli_exec',
            target_ref: targetRef,
          }, span => sendAntigravityMessageDirect({
            lsAddress: parsedAddr.address,
            csrfToken,
            conversationId: body.conversationId,
            title: body.title,
            text: body.text,
            binary: resolveBinary(),
            env,
            signal: reqController.signal,
            execFileImpl,
            diagSpan: span,
          }));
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
      const reason = hasReason(error?.reason) ? error.reason : 'internal_error';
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
        message: error instanceof Error ? error.message : 'Antigravity host operation failed.',
        deliveryUnknown: Boolean(error?.deliveryUnknown),
        ...(error?.archived === true ? { archived: true } : {}),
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
        resolve();
      });
    });
    if (unref) server.unref();
    const { port } = server.address();
    const record = validateHostRecord({
      schemaVersion: 1,
      pid: process.pid,
      port,
      generation,
      token,
      publishedAt: Date.now(),
      lsKey: computeLsKey(parsedAddr.address, csrfToken),
    });

    ensureStateDirectory(directory);
    checkDirectory(directory);
    await withStateLockAsync(directory, async () => {
      throwIfStopped(signal);
      if (fs.existsSync(file)) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw failure('Antigravity host registry entry must be a regular file.', 'state_unavailable');
        }
      }
      const prior = await readRawHosts({ stateDir: directory, signal });
      const live = prior.filter(host => host.generation !== generation && processAlive(host.pid));
      const serialized = serializeHosts([record, ...live]);
      replaceTextSync(file, serialized);
    }, { signal });

    let closing;
    const close = () => {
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
            if (!fs.existsSync(file)) return;
            const prior = await readRawHosts({ stateDir: directory });
            const remaining = prior.filter(host => host.generation !== generation && processAlive(host.pid));
            if (remaining.length === 0) {
              try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
            } else {
              replaceTextSync(file, serializeHosts(remaining));
            }
          });
        } catch {
          // Best-effort cleanup during shutdown.
        }
      })();
      return closing;
    };

    return { port, pid: process.pid, generation, close, checkLsHealth, warmList };
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    try { server.close(); } catch { /* ignore */ }
    throw error;
  }
}

function requestAntigravityHost(host, endpointPath, body, { signal, timeoutMs = 15_000, mutating = false } = {}) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied', { deliveryUnknown: false });
  }
  if (mutating) beforeWrite(signal);
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
    throw failure('Antigravity host request exceeds maximum size.', 'invalid_argument', { deliveryUnknown: false });
  }
  const useContinue = Buffer.byteLength(payload) > EXPECT_CONTINUE_BYTES;
  const pskKey = Buffer.from(host.token, 'hex');
  const waitMs = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));
  const trace = currentTraceId();

  return diagSpan({
    comp: 'antigravity',
    phase: 'host_request',
    transport: 'host',
    host_pid: host.pid,
    budget_ms: waitMs,
  }, span => new Promise((resolve, reject) => {
    let settled = false;
    let wrote = false;
    let responseReceived = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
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
      span.annotate({ http_status: res.statusCode ?? 0 });
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          span.annotate({ detail: 'host_invalid_json' });
          finish(failure('Antigravity host response exceeded the size limit.', 'protocol_incompatible', { deliveryUnknown: wrote }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', err => {
        span.annotate({
          ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
          detail: wrote ? 'host_dropped_after_write' : 'host_connect_error',
        });
        finish(
          wrote
            ? failure('Antigravity host connection dropped after sending; delivery is unconfirmed.', 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure('Antigravity host connection failed.', 'route_unavailable', { unreachableHost: true }),
        );
      });
      res.on('close', () => {
        if (settled || res.complete) return;
        span.annotate({
          detail: wrote ? 'host_dropped_after_write' : 'host_connect_error',
        });
        finish(
          wrote
            ? failure('Antigravity host connection dropped after sending; delivery is unconfirmed.', 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure('Antigravity host connection failed.', 'route_unavailable', { unreachableHost: true }),
        );
      });
      res.on('end', () => {
        if (settled) return;
        let parsed;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
          parsed = JSON.parse(text);
        } catch {
          span.annotate({ detail: 'host_invalid_json' });
          return finish(
            wrote
              ? failure('Antigravity host returned an unreadable confirmation after sending.', 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure('Antigravity host returned invalid JSON.', 'protocol_incompatible'),
          );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          span.annotate({ detail: 'host_invalid_json' });
          return finish(
            wrote
              ? failure('Antigravity host returned an unexpected confirmation shape.', 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure('Antigravity host returned an unexpected response shape.', 'protocol_incompatible'),
          );
        }
        if (parsed.ok !== true) {
          const reason = hasReason(parsed.reason) ? parsed.reason : (wrote ? 'delivery_unconfirmed' : 'internal_error');
          const deliveryUnknown = Boolean(parsed.deliveryUnknown);
          return finish(failure(
            typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message : 'Antigravity host rejected the request.',
            reason,
            {
              deliveryUnknown,
              ...(parsed.archived === true ? { archived: true } : {}),
              ...(parsed.notFound === true ? { notFound: true } : {}),
            },
          ));
        }
        finish(null, parsed);
      });
    });

    const onAbort = () => {
      const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE';
      if (deadline) span.annotate({ detail: 'host_http_timeout' });
      if (wrote) {
        finish(
          deadline
            ? failure('The Antigravity send reached its time limit after starting; delivery is unconfirmed.', 'deadline', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
            : failure('The Antigravity send was cancelled after starting; delivery is unconfirmed.', 'cancelled', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
        );
      } else {
        finish(stopError(signal));
      }
    };

    const timer = setTimeout(() => {
      span.annotate({ detail: 'host_http_timeout' });
      if (wrote) {
        finish(failure('Antigravity host did not confirm delivery in time.', 'delivery_unconfirmed', { deliveryUnknown: true }));
      } else {
        finish(signal?.aborted ? stopError(signal) : failure('Antigravity host did not answer in time.', 'route_unverified'));
      }
    }, waitMs);
    timer.unref?.();

    req.on('error', error => {
      if (settled) return;
      if (responseReceived && (error?.code === 'EPIPE' || error?.code === 'ECONNRESET')) return;
      if (signal?.aborted) return onAbort();
      const errCode = typeof error?.code === 'string' ? error.code : undefined;
      if (wrote) {
        span.annotate({ ...(errCode ? { err_code: errCode } : {}), detail: 'host_dropped_after_write' });
        return finish(failure('Antigravity host disconnected after sending; delivery is unconfirmed.', 'delivery_unconfirmed', { deliveryUnknown: true }));
      }
      span.annotate({
        ...(errCode ? { err_code: errCode } : {}),
        detail: isTlsError(error) ? 'host_tls_error' : 'host_connect_error',
      });
      finish(failure('Antigravity host is not reachable.', 'route_unavailable', { unreachableHost: true }));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();

    const writePayload = () => {
      if (settled || responseReceived) return;
      if (mutating) {
        try {
          beforeWrite(signal);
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

function hasDirectEnv(env) {
  return Boolean(env?.ANTIGRAVITY_LS_ADDRESS && env?.ANTIGRAVITY_CSRF_TOKEN);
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

async function listFromHostGroups(groups, { limit, signal, merged, warnings, issues }) {
  const budgetMs = listBudgetFromSignal(signal);
  const body = budgetMs !== undefined ? { limit, budgetMs } : { limit };

  const outcomes = await Promise.all(groups.map(async group => {
    let groupError;
    for (const host of group) {
      try {
        const response = await requestAntigravityHost(host, '/list', body, { signal });
        return { ok: true, result: response.result ?? { conversations: [], warnings: [] } };
      } catch (error) {
        if (signal?.aborted) return { ok: false, aborted: true, error };
        groupError = error;
      }
    }
    return { ok: false, error: groupError };
  }));

  throwIfStopped(signal);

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
      lastError = entry.error;
      pushIssue(issues, entry.error.reason);
    }
  }
  return { succeeded, lastError };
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

export async function listAntigravityConversations({ stateDir, env = process.env, limit = 20, signal, antigravity } = {}) {
  throwIfStopped(signal);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
  if (antigravity?.list) {
    return antigravity.list({ limit, signal });
  }
  if (hasDirectEnv(env)) {
    annotateDiag({ transport: 'direct' });
    const otherGroups = await otherSurfaceHostGroups({
      stateDir,
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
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
    let direct;
    try {
      const directState = getDirectListState(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);
      const directBudgetMs = listBudgetFromSignal(signal);
      direct = await listAntigravityConversationsDirect({
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        limit,
        signal,
        ...(directBudgetMs !== undefined ? { timeoutMs: directBudgetMs } : {}),
        env,
        stateDir,
        listState: directState,
      });
    } catch (directError) {
      throwIfStopped(signal);
      if ((directError.reason === 'route_unavailable' || directError.reason === 'access_denied') && otherGroups.length > 0) {
        annotateDiag({ transport: 'host' });
        const merged = new Map();
        const warnings = [];
        const issues = [];
        const { succeeded, lastError } = await listFromHostGroups(otherGroups, { limit, signal, merged, warnings, issues });
        if (succeeded > 0) {
          warnings.push('Direct Antigravity Language Server environment was unreachable; used registered Antigravity host instead.');
          if (lastError) {
            warnings.push('Some registered Antigravity hosts did not answer; the conversation list may be incomplete.');
          }
          return { conversations: sortMergedConversations(merged, limit), warnings, ...(issues.length ? { issues } : {}) };
        }
      }
      throw directError;
    }
    if (otherGroups.length === 0) return direct;
    const merged = new Map();
    const warnings = [...(direct.warnings ?? [])];
    const issues = [];
    for (const conv of direct.conversations ?? []) mergeConversation(merged, conv);
    for (const issue of direct.issues ?? []) {
      if (issue?.reason) pushIssue(issues, issue.reason);
    }
    const { lastError } = await listFromHostGroups(otherGroups, { limit, signal, merged, warnings, issues });
    if (lastError) {
      warnings.push('Some registered Antigravity hosts did not answer; the conversation list may be incomplete.');
    }
    return { conversations: sortMergedConversations(merged, limit), warnings, ...(issues.length ? { issues } : {}) };
  }
  annotateDiag({ transport: 'host' });
  const hosts = await getAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failure(NO_LIVE_HOST_MESSAGE, 'route_unavailable');
  }
  const merged = new Map();
  const warnings = [];
  const issues = [];
  const { succeeded, lastError } = await listFromHostGroups(groups, { limit, signal, merged, warnings, issues });
  if (succeeded === 0) {
    throw lastError ?? failure('No registered Antigravity host answered the listing request.', 'route_unavailable');
  }
  if (lastError) {
    warnings.push('Some registered Antigravity hosts did not answer; the conversation list may be incomplete.');
  }
  return { conversations: sortMergedConversations(merged, limit), warnings, ...(issues.length ? { issues } : {}) };
}

async function getFromHostGroups(groups, conversationId, signal) {
  let archivedError;
  let targetMissingError;
  let lastError;
  for (const group of groups) {
    let groupArchivedError;
    let groupMissingError;
    let groupLastError;
    for (const host of group) {
      try {
        const response = await requestAntigravityHost(host, '/get', { conversationId }, { signal });
        return { host, result: response.result };
      } catch (error) {
        throwIfStopped(signal);
        if (error.reason === 'target_unavailable') {
          if (error.archived === true) groupArchivedError = error;
          else groupMissingError = error;
          break;
        }
        groupLastError = error;
      }
    }
    if (groupArchivedError) archivedError ??= groupArchivedError;
    else if (groupMissingError) targetMissingError ??= groupMissingError;
    else if (groupLastError) lastError = groupLastError;
  }
  return { host: null, result: null, archivedError, targetMissingError, lastError };
}

export async function resolveAntigravityTarget({ stateDir, env = process.env, conversationId, signal, antigravity } = {}) {
  throwIfStopped(signal);
  const targetRef = hashRef('target', conversationId);
  if (targetRef) annotateDiag({ target_ref: targetRef });
  if (antigravity?.get) {
    const target = await antigravity.get({ conversationId, signal });
    return { target, host: null };
  }
  if (hasDirectEnv(env)) {
    annotateDiag({ transport: 'direct' });
    try {
      const target = await getAntigravityConversationDirect({
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        conversationId,
        signal,
      });
      return { target, host: null };
    } catch (directError) {
      throwIfStopped(signal);
      const staleDirect = directError.reason === 'route_unavailable' || directError.reason === 'access_denied';
      if (directError.reason !== 'target_unavailable' && !staleDirect) throw directError;
      const otherGroups = await otherSurfaceHostGroups({
        stateDir,
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        signal,
      });
      if (otherGroups.length === 0) throw directError;
      annotateDiag({
        transport: 'host',
        counts: {
          hosts: otherGroups.reduce((sum, group) => sum + group.length, 0),
          groups: otherGroups.length,
        },
      });
      const found = await getFromHostGroups(otherGroups, conversationId, signal);
      if (found.result) return { target: found.result, host: found.host };
      if (found.archivedError) throw found.archivedError;
      if (staleDirect && found.targetMissingError) found.targetMissingError.viaSharedHost = true;
      throw found.lastError ?? found.targetMissingError ?? directError;
    }
  }
  annotateDiag({ transport: 'host' });
  const hosts = await getAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failure(NO_LIVE_HOST_MESSAGE, 'route_unavailable');
  }
  const found = await getFromHostGroups(groups, conversationId, signal);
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
        { signal, timeoutMs: 45_000, mutating: true },
      );
      return response.result;
    } catch (error) {
      throwIfStopped(signal);
      if (!(error?.unreachableHost === true && error?.deliveryUnknown !== true)) {
        throw error;
      }
      failedPreferredError = error;
    }
  }
  if (hasDirectEnv(env)) {
    annotateDiag({ transport: 'direct' });
    // Mandatory pre-write verification immediately before invoking agentapi send-message.
    let target;
    try {
      target = await getAntigravityConversationDirect({
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        conversationId,
        signal,
      });
    } catch (directError) {
      throwIfStopped(signal);
      const staleDirect = directError.reason === 'route_unavailable' || directError.reason === 'access_denied';
      if (directError.reason !== 'target_unavailable' && !staleDirect) throw directError;
      const otherGroups = await otherSurfaceHostGroups({
        stateDir,
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        signal,
      });
      if (otherGroups.length === 0) throw directError;
      annotateDiag({
        transport: 'host',
        counts: {
          hosts: otherGroups.reduce((sum, group) => sum + group.length, 0),
          groups: otherGroups.length,
        },
      });
      const found = await getFromHostGroups(otherGroups, conversationId, signal);
      if (!found.host) {
        throw found.archivedError ?? found.lastError ?? found.targetMissingError ?? directError;
      }
      const response = await requestAntigravityHost(
        found.host,
        '/send',
        { conversationId, title, text },
        { signal, timeoutMs: 45_000, mutating: true },
      );
      return response.result;
    }
    const sent = await sendAntigravityMessageDirect({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      conversationId,
      title,
      text,
      binary,
      env,
      signal,
      execFileImpl,
    });
    return { ...sent, targetStatus: target.status };
  }
  annotateDiag({ transport: 'host' });
  const hosts = await getAntigravityHosts({ stateDir, signal });
  const groups = groupHostsByLsKey(hosts);
  annotateDiag({ counts: { hosts: hosts.length, groups: groups.length } });
  if (hosts.length === 0) {
    throw failedPreferredError ?? failure(NO_LIVE_HOST_MESSAGE, 'route_unavailable');
  }
  const candidates = failedPreferredError
    ? hosts.filter(host => host.generation !== preferredHost.generation)
    : hosts;
  if (candidates.length === 0) {
    throw failedPreferredError;
  }
  let chosen = candidates[0];
  if (candidates.length > 1 || failedPreferredError) {
    const found = await getFromHostGroups(groupHostsByLsKey(candidates), conversationId, signal);
    if (!found.host) {
      throw found.archivedError ?? found.lastError ?? found.targetMissingError ?? failedPreferredError ?? failure('No registered Antigravity host could verify the selected conversation.', 'route_unavailable');
    }
    chosen = found.host;
  }
  const response = await requestAntigravityHost(
    chosen,
    '/send',
    { conversationId, title, text },
    { signal, timeoutMs: 45_000, mutating: true },
  );
  return response.result;
}

export async function probeAntigravityHost({ stateDir, env = process.env, signal, antigravity, binary } = {}) {
  throwIfStopped(signal);
  if (antigravity?.probe) {
    return antigravity.probe({ signal });
  }
  if (hasDirectEnv(env)) {
    const binaryAvailable = Boolean(binary ?? resolveAntigravityExecutable({ env }));
    const directState = getDirectListState(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);
    try {
      await probeAntigravityLsHealth({
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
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
      if (error.reason === 'route_unavailable' || error.reason === 'access_denied') {
        const otherGroups = await otherSurfaceHostGroups({
          stateDir,
          lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
          signal,
        });
        for (const host of otherGroups.flat()) {
          try {
            const health = await requestAntigravityHost(host, '/health', {}, { signal, timeoutMs: 6500 });
            if (health.lsReachable) {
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
          } catch {
            throwIfStopped(signal);
          }
        }
      }
      return {
        configured: true,
        reachable: false,
        mode: 'direct',
        binaryAvailable,
        detail: error.message,
        reason: error.reason ?? 'route_unavailable',
      };
    }
  }

  let hosts;
  try {
    hosts = await getAntigravityHosts({ stateDir, signal });
  } catch (error) {
    throwIfStopped(signal);
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
      detail: 'Saved Antigravity host records are malformed or unreadable.',
      reason: error.reason ?? 'state_unavailable',
    };
  }

  if (hosts.length === 0) {
    return {
      configured: false,
      reachable: false,
      mode: 'none',
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
      detail: NO_LIVE_HOST_MESSAGE,
      reason: 'route_unavailable',
    };
  }

  let fallbackHealth = null;
  let lastError = null;
  for (const host of hosts) {
    try {
      const health = await requestAntigravityHost(host, '/health', {}, { signal, timeoutMs: 6500 });
      if (health.lsReachable) {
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
      fallbackHealth ??= health;
    } catch (error) {
      throwIfStopped(signal);
      lastError = error;
    }
  }

  if (fallbackHealth) {
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
      detail: 'A registered Antigravity host is running, but its Language Server is not reachable.',
      reason: 'route_unavailable',
    };
  }
  return {
    configured: true,
    reachable: false,
    mode: 'host',
    binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
    detail: lastError?.message ?? 'Registered Antigravity host endpoints did not answer.',
    reason: lastError?.reason ?? 'route_unavailable',
  };
}
