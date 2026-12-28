import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import timers from 'node:timers/promises';
import { constants, randomUUID } from 'node:crypto';
import { beforeWrite, CallDeadlineError, cancelledError, deadlineOf, monotonicNow, remainingMs, startCall, stopError, throwIfStopped } from '../../call-time.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { ensureStateDirectory, resolveStateDirectory } from '../../state-directory.mjs';
import { readBoundedJson, replaceTextSync, waitForSharingRetry } from '../../state-files.mjs';
import { processAlive, withStateLockAsync } from '../../state-lock.mjs';
import { errorOutcome, failure } from '../../outcome.mjs';

// The registration is an address only. The native window's existing private inbox token
// authenticates both TLS peers. A stale/replaced port cannot receive plaintext or forge a receipt.
const transport = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256',
  secureOptions: constants.SSL_OP_NO_TICKET };
const HOST = '127.0.0.1';
const MAX_BYTES = 1_048_576;
const MAX_CONNECTIONS = 16;
const MAX_QUEUE_ITEMS = 64;
const MAX_QUEUE_BYTES = 4 * MAX_BYTES;
const POLL_MS = 8_000;
// The 30-second watchdog normally hands off first, but a pending caller proof can defer it.
const LEASE_MS = 40_000;
const HANDOFF_RETRY_MS = [250, 1_000];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const badState = () => failure('The Claude mod inbox registration could not be verified.', 'state_unavailable');
const uncertain = () => failure('The Claude receiver did not confirm the handoff. Inspect the receiving chat before sending again.',
  'delivery_unconfirmed', { deliveryUnknown: true });

function directory(stateDir, create) {
  const root = resolveStateDirectory(stateDir);
  const dir = path.join(root, 'claude-mod-inbox');
  if (create) {
    ensureStateDirectory(root);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw badState(); }
  }
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { if (!create && error.code === 'ENOENT') return null; throw badState(); }
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw badState();
  return dir;
}

const REGISTRY_RETRY_MS = 600;
const REGISTRY_JSON_RETRY_MS = 200;
const REGISTRY_JSON_STALE_MTIME_MS = 2_000;
const REGISTRY_RETRY_STEP_MS = 10;
const REGISTRY_MAX_ATTEMPTS = 80;
const REGISTRY_JSON_MAX_ATTEMPTS = 25;
const retrySleep = new Int32Array(new SharedArrayBuffer(4));

function isTransientRegistrationError(error) {
  const code = error?.code;
  if (code === 'EBUSY') return true;
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

const STAT_OPTIONS = Object.freeze({ bigint: true });

function statMtimeMs(stat) {
  if (typeof stat?.mtimeNs === 'bigint') return Number(stat.mtimeNs / 1_000_000n);
  if (typeof stat?.mtimeMs === 'bigint') return Number(stat.mtimeMs);
  return typeof stat?.mtimeMs === 'number' && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
}

function statSnapshot(file) {
  try {
    const stat = fs.lstatSync(file, STAT_OPTIONS);
    if (!stat.isFile() || stat.isSymbolicLink()) return { unsafe: true };
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs ?? null,
      ctimeNs: stat.ctimeNs ?? null,
      mtimeMs: statMtimeMs(stat),
    };
  } catch (error) {
    return { error };
  }
}

function sameSnapshot(left, right) {
  return Boolean(
    left && right &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeMs === right.mtimeMs,
  );
}

function sleepForRetry(until) {
  const remaining = until - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(retrySleep, 0, 0, Math.min(REGISTRY_RETRY_STEP_MS, Math.ceil(remaining)));
  return true;
}

function registration(dir, pid, { retryJson = true, retryTransient = true, budgetMs = REGISTRY_RETRY_MS, signal } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw badState();
  const file = path.join(dir, `${pid}.json`);
  const baseBudget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : REGISTRY_RETRY_MS;
  const signalBudget = signal?.aborted ? 0 : Math.max(0, remainingMs(signal));
  const effectiveBudgetMs = Math.min(baseBudget, signalBudget);
  const hardUntil = performance.now() + effectiveBudgetMs;
  let attempts = 0;
  let jsonStableAttempts = 0;
  let lastJsonSnapshot = null;
  let jsonStableSince = 0;
  for (;;) {
    attempts++;
    let observed = false;
    try {
      return readBoundedJson(file, 8192, {
        found: () => { observed = true; },
        invalid(phase) {
          const error = badState();
          if (phase === 'open' || phase === 'read' || phase === 'json') error.retryPhase = phase;
          return error;
        },
        validate(value) {
          if (!value || value.pid !== pid || !Number.isSafeInteger(value.owner) || value.owner <= 0 ||
            typeof value.window !== 'string' || typeof value.generation !== 'string' || !uuid.test(value.generation) ||
            !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw badState();
          return value;
        },
      });
    } catch (error) {
      if (effectiveBudgetMs > 0 && !signal?.aborted && attempts < REGISTRY_MAX_ATTEMPTS) {
        if (error?.retryPhase === 'json') {
          if (retryJson) {
            const snapshot = statSnapshot(file);
            if (snapshot.error) {
              if (((retryTransient && isTransientRegistrationError(snapshot.error)) || snapshot.error.code === 'ENOENT') && sleepForRetry(hardUntil)) {
                continue;
              }
            } else if (!snapshot.unsafe && snapshot.mtimeMs !== null && Math.abs(Date.now() - snapshot.mtimeMs) <= REGISTRY_JSON_STALE_MTIME_MS) {
              const nowMs = performance.now();
              if (!sameSnapshot(lastJsonSnapshot, snapshot)) {
                lastJsonSnapshot = snapshot;
                jsonStableSince = nowMs;
                jsonStableAttempts = 0;
              }
              jsonStableAttempts++;
              const jsonUntil = Math.min(hardUntil, jsonStableSince + REGISTRY_JSON_RETRY_MS);
              if (jsonStableAttempts <= REGISTRY_JSON_MAX_ATTEMPTS && sleepForRetry(jsonUntil)) {
                continue;
              }
            }
          }
          throw badState();
        }
        const changed = error?.retryPhase === 'open' || error?.retryPhase === 'read' || (error?.code === 'ENOENT' && observed);
        if (retryTransient && (changed || isTransientRegistrationError(error)) && sleepForRetry(hardUntil)) {
          continue;
        }
      }
      if (error.code === 'ENOENT') return null;
      throw badState();
    }
  }
}

function windowIdentity({ pid, sessionId, procStart, pidDomain }) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !sessionId || !procStart ||
    ![sessionId, procStart, pidDomain].every(v => typeof v === 'string' && v.length <= 256)) throw badState();
  // Use only verified registry fields, separately from anything read from a mod registration.
  return Buffer.from(JSON.stringify([pid, sessionId, procStart, pidDomain])).toString('base64url');
}

function secret(endpoint) {
  if (typeof endpoint.token !== 'string' || !/^[0-9a-f]{32}$/.test(endpoint.token)) throw badState();
  return Buffer.from(endpoint.token, 'hex');
}

function publish(dir, record) {
  let retained = 0;
  for (const file of fs.readdirSync(dir)) {
    if (!/^[1-9]\d{0,9}\.json$/.test(file)) continue;
    const pid = Number.parseInt(file, 10);
    if (pid === record.pid) continue;
    try {
      const old = registration(dir, pid, { retryJson: false, retryTransient: false });
      if (!old) continue;
      if (!processAlive(old.owner) || !processAlive(pid)) {
        fs.unlinkSync(path.join(dir, file));
        continue;
      }
    } catch { /* Leave unverifiable or unremovable entries alone; they still count. */ }
    retained++;
  }
  if (retained >= 256) throw failure('Too many Claude mod inboxes are registered.', 'server_busy');
  replaceTextSync(path.join(dir, `${record.pid}.json`), JSON.stringify(record));
}

const ownershipBusy = () => failure('The previous Claude receiver still owns this window. Retry after it finishes.', 'target_busy');

async function yieldPrevious(dir, endpoint, window, key, { signal } = {}) {
  throwIfStopped(signal);
  let prior;
  try {
    prior = registration(dir, endpoint.pid, { signal });
  } catch (error) {
    throwIfStopped(signal);
    throw error;
  }
  throwIfStopped(signal);
  if (prior && prior.window === window && processAlive(prior.owner)) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve();
      };
      const req = https.request({ ...transport, agent: false, host: HOST, port: prior.port, method: 'POST', path: '/yield',
        pskCallback: () => ({ identity: prior.generation, psk: key }), checkServerIdentity: () => undefined,
        headers: { 'X-Bridge-Window': window } }, res => {
        clearTimeout(timer);
        res.resume();
        done(res.statusCode === 204 ? null : ownershipBusy());
      });
      const timer = setTimeout(() => req.destroy(ownershipBusy()), 5000);
      timer.unref?.();
      const onAbort = () => {
        done(stopError(signal));
        req.destroy();
      };
      req.once('close', () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (!settled) done(ownershipBusy());
      });
      req.on('error', error => done(error.code === 'ECONNREFUSED' ? null : ownershipBusy()));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else req.end();
    });
  }
  return prior;
}

function reply(res, status) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Length': 0, Connection: 'close' });
  res.end();
}

// The sender's name travels with the text, so a message handed to the native inbox keeps its attribution.
const UNSAFE_SENDER_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
function senderOf(header) {
  if (typeof header !== 'string' || header.length > 1024) return undefined;
  let name;
  try { name = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(header, 'base64url')); } catch { return undefined; }
  return name.trim() && name.length <= 200 && !UNSAFE_SENDER_CHARS.test(name) ? name : undefined;
}

/** One recipient MCP owns this listener. Only a long poll from its actual mod publishes it. */
export function createClaudeModInbox(stateDir, endpoint) {
  const window = windowIdentity(endpoint);
  const key = secret(endpoint);
  const generation = randomUUID();
  const startAbort = new AbortController();
  const sockets = new Set();
  // Reserve in arrival order, including incomplete uploads in both capacity limits.
  const queue = new Set();
  let canJoinHandoff;
  let dir, startup, server, waiter, shutdown, closeSignal, queueBytes = 0, lease = 0, closing = false, closed = false, yielded = false, published = false;
  const hasPending = () => Array.from(queue).some(slot => slot.taken || slot.text !== undefined);

  function offer() {
    if (closing) return;
    const first = queue.values().next().value;
    if (!first) return;
    if (first.waitingForContinue) {
      first.waitingForContinue = false;
      first.legacyResponse.writeContinue();
    }
    if (!waiter || first.text === undefined || first.taken) return;
    first.taken = true;
    waiter({ id: first.id, text: first.text, ...(first.legacy ? {} : { queued: true }) });
  }

  function remove(slot) {
    if (queue.delete(slot)) {
      queueBytes -= slot.length;
      slot.wake?.();
      offer();
    }
  }

  function finishClaim(id, accepted) {
    const slot = queue.values().next().value;
    if (!slot?.taken || slot.id !== id) return false;
    if (slot.legacyResponse && !slot.legacyResponse.destroyed) {
      if (accepted === undefined) slot.legacyResponse.destroy();
      else reply(slot.legacyResponse, accepted ? 200 : 403);
    }
    remove(slot);
    return true;
  }

  // Keep the head through transient pre-write failures. Never replay a claim Claude may have
  // seen or a native write whose delivery is uncertain.
  async function drain(forward, signal, exposedId) {
    for (let slot; (slot = queue.values().next().value) && !signal?.aborted;) {
      if (slot.taken && (slot.legacy || exposedId === undefined || exposedId === slot.id)) finishClaim(slot.id);
      else if (slot.legacy) {
        // A legacy sender must not fall through to native delivery ahead of this hand-off.
        if (slot.legacyResponse && !slot.legacyResponse.destroyed) reply(slot.legacyResponse, slot.waitingForContinue ? 429 : 403);
        remove(slot);
      } else if (slot.text === undefined) {
        await new Promise(resolve => {
          slot.wake = () => { signal?.removeEventListener('abort', slot.wake); resolve(); };
          signal?.addEventListener('abort', slot.wake, { once: true });
        });
      } else {
        for (let attempt = 0; !signal?.aborted; attempt++) {
          try { await forward({ text: slot.text, from: slot.from }); break; }
          catch (error) {
            canJoinHandoff = undefined;
            const { reason, delivered } = errorOutcome(error);
            const delay = HANDOFF_RETRY_MS[attempt];
            if (delay === undefined || delivered !== false ||
                (reason !== 'target_busy' && reason !== 'target_unverified')) break;
            try { await timers.setTimeout(delay, undefined, { signal }); }
            catch { return; } // Shutdown interrupted the backoff.
          }
        }
        remove(slot);
      }
    }
  }

  async function start() {
    if (hasUnsafeNodeDebug()) {
      throw failure(`Node debug tracing can expose bridge headers and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied');
    }
    dir = directory(stateDir, true);
    server = https.createServer({ ...transport, handshakeTimeout: 2000,
      pskCallback: (_socket, identity) => identity === generation ? key : null });
    server.maxConnections = MAX_CONNECTIONS;
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.setTimeout(55_000, () => socket.destroy());
    });
    server.on('request', (req, res) => {
      if (req.method !== 'POST' || req.url !== '/yield' || req.headers['x-bridge-window'] !== window) return reply(res, 400);
      if (closing || queue.size) return reply(res, 429);
      // Grant takeover only after stopping intake, so a body cannot queue between consent and publication.
      yielded = true;
      reply(res, 204);
      waiter?.(null, failure('Another Claude receiver is replacing this window.', 'caller_changed'));
    });
    server.on('checkContinue', (req, res) => {
      if (req.method !== 'POST' || req.url !== '/' || req.headers['x-bridge-window'] !== window) return reply(res, 409);
      const queuedReceipt = req.headers['x-bridge-receipt'] === 'queued';
      if (closed || yielded) return reply(res, 404);
      if (closing) {
        if (!queuedReceipt || !canJoinHandoff?.()) return reply(res, 429);
      } else if (performance.now() > lease) {
        // A 404 selects native delivery, which would bypass even an incomplete reservation.
        return reply(res, queue.size ? 429 : 404);
      }
      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BYTES || req.headers['transfer-encoding']) return reply(res, 400);
      if (queue.size >= MAX_QUEUE_ITEMS || queueBytes + length > MAX_QUEUE_BYTES) return reply(res, 429);
      const slot = { id: randomUUID(), length, taken: false, legacy: !queuedReceipt, waitingForContinue: !queuedReceipt,
        legacyResponse: queuedReceipt ? undefined : res, from: senderOf(req.headers['x-bridge-from']) };
      queue.add(slot);
      queueBytes += length;
      res.once('close', () => {
        // A complete, queue-acknowledged body belongs to this receiver even if its reply was lost.
        // A taken legacy claim is also still owned by the mod until its settle or abandon.
        if (slot.taken) slot.legacyResponse = undefined;
        else if (!queuedReceipt || slot.text === undefined) remove(slot);
      });
      req.on('error', () => res.destroy());
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > length) { res.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (closed || res.destroyed || !queue.has(slot)) return;
        if (size !== length) { remove(slot); return reply(res, 400); }
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)); }
        catch { remove(slot); return reply(res, 400); }
        if (closing && closeSignal?.aborted) { remove(slot); res.destroy(); return; }
        slot.text = text;
        if (queuedReceipt) reply(res, 202);
        slot.wake?.();
        offer();
      });
      // Older senders expect to retain the body until their request is at the head of the queue.
      if (queuedReceipt) res.writeContinue(); else offer();
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, HOST, () => { server.off('error', reject); resolve(); });
      });
      server.unref();
      const prior = await yieldPrevious(dir, endpoint, window, key, { signal: startAbort.signal });
      await withStateLockAsync(dir, () => {
        if (!closing && !closed) {
          const current = registration(dir, endpoint.pid, { signal: startAbort.signal });
          if (current && current.generation !== prior?.generation) throw ownershipBusy();
          publish(dir, { pid: endpoint.pid, owner: process.pid, window, generation, port: server.address().port });
          published = true;
          lease = performance.now() + LEASE_MS;
        }
      }, { signal: startAbort.signal });
    } catch (error) {
      server.close();
      for (const socket of sockets) socket.destroy();
      if (closing || closed) throw failure('The Claude mod receiver has closed.', 'target_changed');
      throw error.reason ? error : badState();
    }
  }

  function ready() {
    if (closing) throw failure('The Claude mod receiver has closed.', 'target_changed');
    return startup ??= start().catch(error => { startup = undefined; throw error; });
  }
  return {
    ready,
    hasPending,
    renew() { if (!closing) lease = performance.now() + LEASE_MS; },
    async take({ signal } = {}) {
      throwIfStopped(signal);
      if (closing) return null;
      const starting = ready();
      try {
        if (signal) {
          starting.catch(() => {});
          let onAbort;
          try {
            await Promise.race([
              starting,
              new Promise((_, reject) => {
                onAbort = () => reject(stopError(signal));
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
              }),
            ]);
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        } else {
          await starting;
        }
      } catch (error) {
        if (closing && !signal?.aborted) return null;
        throw error;
      }
      throwIfStopped(signal);
      if (closing) return null;
      if (yielded) throw failure('Another Claude receiver is replacing this window.', 'caller_changed');
      if (waiter) throw failure('The Claude mod already has an outstanding receive.', 'target_busy');
      lease = performance.now() + LEASE_MS;
      const rem = remainingMs(signal);
      const deadlineBinding = deadlineOf(signal) !== undefined && rem <= POLL_MS;
      return new Promise((resolve, reject) => {
        let timer = null;
        const done = (item, error) => {
          if (timer) { clearTimeout(timer); timer = null; }
          signal?.removeEventListener('abort', abort);
          waiter = undefined;
          if (error) reject(error); else resolve(item);
        };
        const abort = () => done(null, stopError(signal));
        if (!deadlineBinding) {
          timer = setTimeout(
            () => done(null, signal?.aborted ? stopError(signal) : remainingMs(signal) <= 0 ? new CallDeadlineError(signal) : undefined),
            POLL_MS,
          );
        }
        waiter = done;
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort(); else offer();
      });
    },
    settle(id, accepted) {
      return typeof accepted === 'boolean' && finishClaim(id, accepted);
    },
    abandon(id) { return finishClaim(id); },
    // Claude refused the prompt without showing it, as after Esc: the message waits at the head again.
    // An older sender is still waiting for its reply instead and learns that no turn took it.
    release(id) {
      const slot = queue.values().next().value;
      if (!slot?.taken || slot.id !== id) return false;
      if (slot.legacy) return finishClaim(id, false);
      slot.taken = false;
      offer();
      return true;
    },
    /** With `forward`, first hand the untaken queue over in order; `signal` ends that early. */
    close({ forward, signal, exposedId, isStopping } = {}) {
      if (closing) return shutdown;
      closing = true;
      closeSignal = signal;
      startAbort.abort(signal?.aborted ? signal.reason : undefined);
      waiter?.(null);
      return shutdown = (async () => {
        if (forward) {
          canJoinHandoff = () => !signal?.aborted && !isStopping?.();
          await drain(forward, signal, exposedId);
        }
        closed = true;
        queue.clear();
        queueBytes = 0;
        if (!startup) return;
        try { await startup; } catch { return; }
        server.close();
        for (const socket of sockets) socket.destroy();
        if (!published || signal?.aborted) return;
        try {
          await withStateLockAsync(dir, () => {
            if (registration(dir, endpoint.pid, { signal })?.generation === generation) {
              const file = path.join(dir, `${endpoint.pid}.json`);
              const until = performance.now() + 1000;
              for (;;) {
                try { fs.unlinkSync(file); break; }
                catch (error) {
                  if (error.code === 'ENOENT') break;
                  if (!waitForSharingRetry(error, until)) throw error;
                }
              }
            }
          }, { signal });
        } catch (error) {
          if (signal?.aborted) return;
          throw error;
        }
      })();
    },
  };
}

function createVerifyScope(signal) {
  const parentDeadline = deadlineOf(signal);
  if (Number.isFinite(parentDeadline)) {
    const startedAt = monotonicNow();
    return startCall({ cancelSignal: signal, startedAt, deadlineMs: Math.max(0, parentDeadline - startedAt) + 1 });
  }
  const controller = new AbortController();
  const onParent = () => controller.abort(signal.reason ?? cancelledError());
  signal?.addEventListener('abort', onParent, { once: true });
  if (signal?.aborted) onParent();
  return {
    signal: controller.signal,
    cancel(reason) { controller.abort(reason ?? cancelledError()); },
    dispose() { signal?.removeEventListener('abort', onParent); },
  };
}

/** A missing live receiver may use the native route. After the body is written only an
 * authenticated positive or negative reply settles it. A disconnect never triggers fallback. */
export async function sendToClaudeMod({ stateDir, endpoint, message, from, signal, verify, timeoutMs = 50_000 }) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose bridge headers and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied');
  }
  const dir = directory(stateDir, false);
  if (!dir) return null;
  let record;
  try {
    record = registration(dir, endpoint.pid, { signal });
  } catch (error) {
    throwIfStopped(signal);
    throw error;
  }
  throwIfStopped(signal);
  if (!record || record.window !== windowIdentity(endpoint) || !processAlive(record.owner)) return null;
  const key = secret(endpoint);
  const length = Buffer.byteLength(message);
  if (!length || length > MAX_BYTES || !message.isWellFormed()) throw failure('Message exceeds the Claude mod inbox limits.', 'invalid_argument');
  return new Promise((resolve, reject) => {
    let writing = false, finished = false, verifying = false, authenticated = false, verifyScope;
    const req = https.request({ ...transport, agent: false, host: HOST, port: record.port, method: 'POST',
      pskCallback: () => ({ identity: record.generation, psk: key }),
      // PSK authentication proves the peer. There is intentionally no X.509 hostname/certificate.
      checkServerIdentity: () => undefined,
      headers: { Expect: '100-continue', 'Content-Length': length, 'X-Bridge-Window': record.window, 'X-Bridge-Receipt': 'queued',
        ...(from === undefined ? {} : { 'X-Bridge-From': Buffer.from(from).toString('base64url') }) } });
    const failConnection = () => failure('Could not authenticate the selected Claude mod inbox.', 'target_unverified');
    const abort = () => finish(writing ? uncertain() : stopError(signal));
    const rem = remainingMs(signal);
    const deadlineBinding = deadlineOf(signal) !== undefined && rem <= timeoutMs;
    // An authenticated sender still without its 100 Continue is waiting behind earlier deliveries.
    let timer = setTimeout(() => {
      if (!writing && (signal?.aborted || deadlineBinding || remainingMs(signal) <= 0)) {
        return finish(signal?.aborted ? stopError(signal) : new CallDeadlineError(signal));
      }
      finish(
        writing ? uncertain()
        : authenticated && verifying ? failure('Could not verify the selected Claude conversation before sending. Nothing was sent.', 'target_unverified')
        : authenticated ? failure('The Claude mod is still handling earlier bridge deliveries. Nothing was sent.', 'target_busy')
        : failConnection(),
      );
    }, Math.ceil(Math.max(0, Math.min(timeoutMs, rem))));
    timer.unref?.();
    req.on('socket', socket => socket.once('secureConnect', () => { authenticated = true; }));
    function finish(error, value) {
      if (finished) return;
      finished = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      signal?.removeEventListener('abort', abort);
      if (verifyScope) {
        verifyScope.cancel(signal?.aborted ? signal.reason : undefined);
        verifyScope.dispose();
        verifyScope = undefined;
      }
      req.destroy();
      if (error) reject(error); else resolve(value);
    }
    req.on('error', error => {
      if (!writing && !verifying && error.code === 'ECONNREFUSED') return finish(null, null);
      finish(writing ? uncertain() : failConnection());
    });
    req.on('response', res => {
      res.resume();
      if (writing && res.statusCode === 202) return finish(null, { status: 'queued', method: 'claude_mod', acknowledged: true });
      if (writing && res.statusCode === 200) return finish(null, { status: 'written', method: 'claude_mod', acknowledged: true });
      if (res.statusCode === 403) return finish(failure('The Claude mod declined the message; no turn took it.', 'request_rejected'));
      if (writing) return finish(uncertain());
      if (res.statusCode === 404) return finish(null, null);
      if (res.statusCode === 429) return finish(failure('The Claude mod cannot accept another bridge delivery yet.', 'target_busy'));
      finish(failConnection());
    });
    req.on('continue', async () => {
      if (finished || verifying) return;
      verifying = true;
      try {
        throwIfStopped(signal);
        verifyScope = createVerifyScope(signal);
        try { await verify(verifyScope.signal); }
        finally { verifyScope?.dispose(); verifyScope = undefined; }
        if (finished) return;
        let current;
        try {
          current = registration(dir, endpoint.pid, { signal });
        } catch (error) {
          throwIfStopped(signal);
          throw error;
        }
        throwIfStopped(signal);
        if (current?.generation !== record.generation) throw failure('The Claude mod was reloaded before delivery.', 'target_changed');
        beforeWrite(signal);
        if (deadlineOf(signal) !== undefined && remainingMs(signal) <= timeoutMs) {
          clearTimeout(timer);
          timer = undefined;
        }
        writing = true;
        req.end(message);
      } catch (error) { finish(writing ? uncertain() : error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort(); else req.flushHeaders();
  });
}
