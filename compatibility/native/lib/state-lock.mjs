// One on-disk protocol for sync maintenance callers, old binaries and async MCP mutations.
// The two drivers differ only in how they obtain process evidence, yield and wait for the callback.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { readProcessStart } from './providers/claude/process.mjs';
import { CallDeadlineError, deadlineOf, inquire, stopError, throwIfStopped } from './call-time.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { readBoundedJson } from './state-files.mjs';
import { pinnedPowerShellPath, scrubChildEnv } from './child-env.mjs';
import { currentTraceId, diagEvent } from './diagnostics.mjs';
import { failure } from './outcome.mjs';

function emitLockDiag(fields, stateDir) {
  if (currentTraceId()) {
    diagEvent(fields, stateDir ? { stateDir } : undefined);
  } else if (stateDir) {
    diagEvent(fields, { stateDir });
  } else if (process.env.MULTI_AGENT_BRIDGE_STATE_DIR) {
    diagEvent(fields, { env: process.env });
  }
}

const sleep = new Int32Array(new SharedArrayBuffer(4));
const sharing = e => process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code);
const macStart = /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
const validDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
const iso = raw => macStart.test(raw) && Number.isFinite(Date.parse(`${raw} UTC`)) ? new Date(Date.parse(`${raw} UTC`)).toISOString() : null;
const winMs = ft => Number((BigInt(ft) - 116444736000000000n) / 10000n);
const isFt = s => typeof s === 'string' && /^\d{1,20}$/.test(s);
const OWN_START_WARMUP_MS = 10_000;
const OWN_START_RETRY_BACKOFF_MS = 5_000;
const FOREIGN_PROBE_INTERVAL_MS = 500;
const MAX_PID = 0x7fffffff;
const ownerIdentityKey = value => `${value.pid}\0${typeof value.token === 'string' ? value.token : ''}\0${value.procStartFt ?? ''}\0${value.procStartUtc ?? ''}\0${value.procStartMs ?? ''}`;
let ownStart;
let ownStartWarmup = null;
let ownStartRetryAfter = 0;

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function readMacProcessStart(pid, { spawnImpl = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return null;
  try {
    const r = spawnImpl('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000, maxBuffer: 16384, env: { ...scrubChildEnv(process.env), LC_ALL: 'C', TZ: 'UTC' } });
    return !r.error && r.status === 0 && typeof r.stdout === 'string' ? iso(r.stdout.trim()) : null;
  } catch { return null; }
}
export function macLockOwnerAlive(owner, { isAlive = processAlive, readStart = readMacProcessStart } = {}) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || owner.pid > MAX_PID || !isAlive(owner.pid)) return false;
  if (!validDate(owner.procStartUtc)) return true; // Civil time cannot disprove a tokenless live owner.
  try { const actual = readStart(owner.pid); return !validDate(actual) || actual === owner.procStartUtc; } catch { return true; }
}

function syncStart(pid, remaining = Infinity) {
  if (remaining <= 0) return null;
  if (process.platform === 'darwin') return readMacProcessStart(pid);
  if (process.platform !== 'win32') return null;
  try {
    const r = spawnSync(pinnedPowerShellPath(process.env), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`], { encoding: 'utf8', windowsHide: true, timeout: Math.min(2500, Math.ceil(remaining)), maxBuffer: 16384, env: scrubChildEnv(process.env) });
    return !r.error && r.status === 0 && isFt(r.stdout?.trim()) ? r.stdout.trim() : null;
  } catch { return null; }
}
function resolveOwnStartSync(remaining) {
  // An inconclusive query can still publish a PID-only owner. Do not start
  // another shell while the shared helper is cold or in its retry window.
  if (ownStartWarmup || mono() < ownStartRetryAfter || remaining <= 0) return null;
  const start = syncStart(process.pid, remaining);
  if (!start) ownStartRetryAfter = mono() + OWN_START_RETRY_BACKOFF_MS;
  return start;
}
function parseProcessStart(value) {
  if (!value?.start) return null;
  if (process.platform === 'win32') return isFt(value.start) ? value.start : null;
  if (process.platform === 'darwin') return iso(value.start);
  return null;
}
function warmOwnStart() {
  if (ownStart) return Promise.resolve(ownStart);
  if (!['win32', 'darwin'].includes(process.platform)) return Promise.resolve(null);
  if (ownStartWarmup) return ownStartWarmup;
  if (mono() < ownStartRetryAfter) return Promise.resolve(null);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OWN_START_WARMUP_MS);
  timer.unref?.();
  const pending = Promise.resolve()
    .then(() => readProcessStart(process.pid, { signal: controller.signal, killOnAbort: false }))
    .then(value => {
      const parsed = parseProcessStart(value);
      if (parsed) ownStart = parsed;
      else ownStartRetryAfter = mono() + OWN_START_RETRY_BACKOFF_MS;
      return ownStart ?? null;
    })
    .catch(() => {
      ownStartRetryAfter = mono() + OWN_START_RETRY_BACKOFF_MS;
      return ownStart ?? null;
    })
    .finally(() => {
      clearTimeout(timer);
      if (ownStartWarmup === pending) ownStartWarmup = null;
    });
  ownStartWarmup = pending;
  return pending;
}
async function resolveOwnStartAsync({ signal, remaining, settle = false }) {
  if (ownStart) return ownStart;
  if (!['win32', 'darwin'].includes(process.platform)) return null;
  throwIfStopped(signal);
  const alreadyWarming = Boolean(ownStartWarmup);
  const warmup = warmOwnStart();
  if (ownStart) return ownStart;
  // Cap caller wait without aborting/killing the shared background warmup probe.
  // Settlement and follow-up calls while warmup is still booting stay well inside the 1000ms settlement budget.
  const maxWait = (settle || alreadyWarming || remaining <= 1000)
    ? Math.max(0, Math.min(200, Math.floor(remaining / 4)))
    : Math.max(0, Math.min(1500, remaining));
  if (maxWait < 1) return ownStart ?? null;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(stopError(signal));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(ownStart ?? null), maxWait);
    timer.unref?.();
    warmup.then(value => finish(value ?? ownStart ?? null));
  });
}
async function asyncStart(pid, { signal, until, attempts, killOnAbort = false } = {}) {
  if (!['win32', 'darwin'].includes(process.platform)) return null;
  try {
    const value = await inquire(
      a => readProcessStart(pid, { signal: a.signal, killOnAbort }),
      { signal, until, ...(attempts ? { attempts } : {}) },
    );
    return parseProcessStart(value);
  } catch (error) {
    throwIfStopped(signal);
    if (error?.code === 'BRIDGE_DEADLINE' || error?.code === 'ABORT_ERR') throw error;
    return null;
  } // An inconclusive query never authorizes takeover.
}

// Keep one OS query in flight while the same owner holds the lock. A handoff
// or an unreadable snapshot ends the wait, never proving that the owner died.
async function probeWhileHeld(file, owner, { signal, remaining, until, probe }, state) {
  const key = ownerIdentityKey(owner);
  const controller = new AbortController();
  let timer;
  let finished = false;
  let finishChanged;
  const onSignalAbort = () => {
    controller.abort(signal.reason);
    finishChanged?.('stopped');
  };
  const changed = new Promise(resolve => {
    finishChanged = reason => {
      if (finished) return;
      finished = true;
      if (state) state.reason = reason;
      resolve(null);
    };
    if (signal?.aborted) { finishChanged('stopped'); return; }
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    timer = setInterval(() => {
      if (signal?.aborted || remaining() <= 0) { finishChanged('stopped'); return; }
      if (!processAlive(owner.pid)) { finishChanged('dead'); return; }
      try {
        if (ownerIdentityKey(readOwner(file)) === key) return;
        finishChanged('owner_changed');
      } catch (error) {
        finishChanged(error?.code === 'ENOENT' ? 'enoent' : 'read_error');
      }
    }, 15);
  });
  if (finished) {
    clearInterval(timer);
    signal?.removeEventListener('abort', onSignalAbort);
    return null;
  }
  const query = Promise.resolve()
    .then(() => (probe ? probe(owner.pid, remaining())
      : asyncStart(owner.pid, {
          signal: controller.signal,
          until: typeof until === 'function' ? until() : until,
          attempts: 1,
          killOnAbort: false,
        })))
    .then(result => {
      if (!finished) {
        finished = true;
        if (state) state.reason = 'probed';
      }
      return result;
    });
  query.catch(() => {});
  try {
    return await Promise.race([query, changed]);
  } finally {
    clearInterval(timer);
    signal?.removeEventListener('abort', onSignalAbort);
    controller.abort(signal?.aborted ? signal.reason : undefined);
  }
}

function publish(file, owner) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { flag: 'wx', mode: 0o600, flush: true });
    try { fs.linkSync(tmp, file); } catch (e) {
      if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw failure('Bridge storage requires a writable local volume that supports hard links. Move the state directory with all bridge sessions stopped, then run bridge_doctor.', 'state_unavailable', { code: 'LOCK_LINKS_UNSUPPORTED' });
      throw e;
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}
function readOwner(file) {
  const incomplete = () => failure('The saved bridge records have an unverifiable lock owner. Quit all apps, stop all bridge servers and installers, back up the complete state and follow the offline lock recovery steps in docs/REFERENCE.md.', 'state_unavailable', { code: 'LOCK_INCOMPLETE' });
  const parentStat = fs.lstatSync(path.dirname(file));
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw incomplete();
  return readBoundedJson(file, 8192, {
    invalid(phase) {
      if (phase === 'open' || phase === 'read') {
        const error = new Error('Bridge lock changed while reading.');
        error.code = 'LOCK_CHANGED';
        return error;
      }
      return incomplete();
    },
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isSafeInteger(value.pid) || value.pid <= 0 || value.pid > MAX_PID) throw incomplete();
      return value;
    },
  });
}
// Read-only doctor check. Never acquire, remove or refresh either lock while diagnosing it.
export async function inspectStateLocks(directory, { signal, probe = pid => asyncStart(pid, { signal, until: mono() + 750 }) } = {}) {
  throwIfStopped(signal);
  const offline = 'Quit all apps, stop every bridge server and installer, and back up the complete state. Follow the offline lock recovery steps in docs/REFERENCE.md; do not resend to reconstruct a receipt.';
  const transient = { status: 'warning', detail: 'The lock changed while it was inspected; retry bridge_doctor.' };
  const retryTransient = async fn => {
    const end = mono() + 300;
    for (let attempt = 1; ; attempt++) {
      throwIfStopped(signal);
      try { return fn(); }
      catch (e) {
        if (!(e?.code === 'LOCK_CHANGED' || sharing(e))) throw e;
        const localLeft = end - mono();
        if (attempt >= 4 || localLeft < 1) {
          throwIfStopped(signal);
          throw Object.assign(new Error('The lock changed while it was inspected.'), { code: 'LOCK_INSPECT_TRANSIENT' });
        }
        await delay(Math.min(50, Math.ceil(localLeft)), undefined, { signal }).catch(err => { throwIfStopped(signal); throw err; });
        throwIfStopped(signal);
      }
    }
  };
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { status: 'fail', detail: 'The lock location cannot be verified. Check the configured state directory.' };
    const ownerPath = path.join(directory, 'state.lock'), guardPath = path.join(directory, 'state.lock.recovery');
    const unknown = { status: 'fail', detail: `The lock owner cannot be verified. If another bridge is just starting, check again after it finishes. If the condition persists: ${offline}` };
    const vacant = { status: 'pass', detail: 'A recovery marker remains, but no owner lock is present. The marker does not block a new acquisition while the owner lock is absent. Leave it in place.' };
    let owner;
    try { owner = await retryTransient(() => readOwner(ownerPath)); } catch (e) {
      throwIfStopped(signal);
      if (e?.code === 'LOCK_INSPECT_TRANSIENT') return transient;
      if (e?.code !== 'ENOENT') return unknown;
      await retryTransient(() => fs.lstatSync(guardPath)); // ENOENT: neither file exists. A free lock is acquired without inspecting the marker.
      return vacant;
    }
    await retryTransient(() => fs.lstatSync(guardPath)); // A complete owner lock without a marker is normal.
    const prove = async value => {
      let inconclusive = false;
      const step = alive(value, { start: async pid => { const actual = await probe(pid); throwIfStopped(signal); inconclusive = !actual; return actual; } });
      let state = step.next(); while (!state.done) state = step.next(await state.value);
      throwIfStopped(signal);
      return inconclusive ? null : state.value;
    };
    const running = await prove(owner);
    if (running) return; // A live owner releases its own lock; the recovery marker matters only for takeover.
    if (running === null) return { status: 'warning', detail: 'Could not verify the lock owner. Leave the locks alone and check again after the current operation finishes.' };
    let guard;
    try { guard = await retryTransient(() => readOwner(guardPath)); } catch (e) {
      throwIfStopped(signal);
      if (e?.code === 'LOCK_INSPECT_TRANSIENT') return transient;
      if (e?.code === 'ENOENT') return;
      return unknown;
    }
    const recovering = await prove(guard);
    // A process check can yield: do not prescribe offline recovery for a lock already released or replaced.
    try { if (JSON.stringify(await retryTransient(() => readOwner(ownerPath))) !== JSON.stringify(owner)) return; } catch (e) {
      throwIfStopped(signal);
      if (e?.code === 'LOCK_INSPECT_TRANSIENT') return transient;
      if (e?.code === 'ENOENT') {
        await retryTransient(() => fs.lstatSync(guardPath));
        return vacant;
      }
      return unknown;
    }
    try { if (JSON.stringify(await retryTransient(() => readOwner(guardPath))) !== JSON.stringify(guard)) return; } catch (e) {
      throwIfStopped(signal);
      if (e?.code === 'LOCK_INSPECT_TRANSIENT') return transient;
      if (e?.code === 'ENOENT') return;
      return unknown;
    }
    if (recovering === false) return { status: 'fail', detail: `Recovery was interrupted and its owner no longer runs. ${offline}` };
    if (recovering === null) return { status: 'warning', detail: 'Could not verify the recovery owner. Leave the locks alone and check again after the current operation finishes.' };
  } catch (e) {
    throwIfStopped(signal);
    if (e?.code === 'BRIDGE_DEADLINE' || e?.code === 'ABORT_ERR') throw e;
    if (e?.code === 'LOCK_INSPECT_TRANSIENT') return transient;
    if (e?.code !== 'ENOENT') return { status: 'fail', detail: 'The bridge could not inspect the lock location. Check access to the shared state.' };
  }
}

function* alive(owner, io) {
  if (!processAlive(owner.pid)) return false;
  if (owner.pid === process.pid && !owner.procStartFt && !owner.procStartUtc && !Number.isSafeInteger(owner.procStartMs)) return true;
  if (process.platform === 'darwin' && validDate(owner.procStartUtc)) {
    const actual = (io.useOwnStartCache && owner.pid === process.pid && validDate(ownStart))
      ? ownStart
      : yield io.start(owner.pid);
    if (!validDate(actual)) return true;
    const matched = actual === owner.procStartUtc;
    if (matched) io.onVerified?.();
    return matched;
  }
  if (process.platform === 'win32' && (isFt(owner.procStartFt) || Number.isSafeInteger(owner.procStartMs))) {
    const actual = (io.useOwnStartCache && owner.pid === process.pid && isFt(ownStart))
      ? ownStart
      : yield io.start(owner.pid);
    if (!isFt(actual)) return true;
    const matched = isFt(owner.procStartFt)
      ? actual === owner.procStartFt
      : Math.abs(winMs(actual) - owner.procStartMs) <= 5000;
    if (matched) io.onVerified?.();
    return matched;
  }
  return true;
}

// Only tokens this process ceased using may be reaped on its behalf. This is not stale-by-age
// recovery. Recheck the token for every unlink, including after a sharing violation.
const pendingRelease = new Map();
let cleaner;
function clean(file, token) {
  try { if (readOwner(file).token === token) fs.unlinkSync(file); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (pendingRelease.get(file) === token) pendingRelease.delete(file);
}
function remember(file, token) {
  pendingRelease.set(file, token);
  if (!cleaner) {
    cleaner = setInterval(() => {
      for (const [file, token] of pendingRelease) try { clean(file, token); } catch {}
      if (!pendingRelease.size) { clearInterval(cleaner); cleaner = undefined; }
    }, 1000);
    cleaner.unref();
  }
}
function* release(file, token, io) {
  const end = io.now() + 1000;
  for (;;) {
    try { clean(file, token); return; } catch (e) {
      if ((sharing(e) || e.code === 'LOCK_CHANGED') && io.now() < end) { yield io.pause(15, false); continue; }
      remember(file, token); return; // The callback has finished. Do not turn a commit into a failed send.
    }
  }
}
// Released macOS readers distinguish an explicitly unknown start token from a legacy owner with
// only a civil timestamp. Never invite a legacy clock comparison when our start probe failed.
function publisherIdentity(platform, start) {
  if (platform === 'darwin') return { procStartUtc: validDate(start) ? start : null };
  return platform === 'win32' && isFt(start) ? { procStartFt: start, procStartMs: winMs(start) } : {};
}
function* transaction(directory, callback, io) {
  const startedAt = io.now();
  const elapsedFrom = origin => Math.max(0, Math.round(io.now() - origin));
  const busy = () => failure('Bridge state is busy. Wait for the current operation to finish, then retry.', 'state_busy');
  const check = () => {
    throwIfStopped(io.signal);
    if (io.now() >= io.until) {
      throwIfStopped(io.signal);
      if (io.deadlineBinding) throw new CallDeadlineError(io.signal);
      emitLockDiag({
        comp: 'store', lvl: 'error', op: 'rpc', phase: 'lock', ok: false,
        ms: elapsedFrom(startedAt), reason: 'state_busy', detail: 'lock_busy',
      }, io.stateDir);
      throw busy();
    }
  };
  // Early route-compatible writers created an empty exclusive file, then wrote its PID.
  // Give the publisher a bounded chance to finish; never unlink an incomplete owner.
  let lockIncompleteUntil;
  let guardIncompleteUntil;
  const retry = function* (e, kind = 'lock') {
    throwIfStopped(io.signal);
    if (e.code === 'LOCK_INCOMPLETE') {
      const t = io.now();
      if (io.deadlineBinding && t >= io.until) check();
      if (kind === 'guard') {
        guardIncompleteUntil ??= t + 500;
        if (t >= guardIncompleteUntil) throw e;
      } else {
        lockIncompleteUntil ??= t + 500;
        if (t >= lockIncompleteUntil) throw e;
      }
      check();
    } else if (e.code === 'LOCK_CHANGED') {
      check();
    } else if (!sharing(e)) {
      throw e;
    } else if (io.now() >= io.until) {
      throwIfStopped(io.signal);
      if (io.deadlineBinding) check();
      throw e;
    }
    throwIfStopped(io.signal); yield io.pause(15, true);
  };
  const prepareDirectory = () => {
    ensureStateDirectory(directory);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw failure('The lock location must be a real local directory. Check the configured state directory.', 'state_unavailable');
    }
  };
  throwIfStopped(io.signal);
  prepareDirectory();
  const lock = path.join(directory, 'state.lock'), guard = path.join(directory, 'state.lock.recovery');
  for (const file of [lock, guard]) if (pendingRelease.has(file)) try { clean(file, pendingRelease.get(file)); } catch {}
  const token = randomUUID();
  const start = (io.useOwnStartCache ? ownStart : undefined) ?? (yield io.ownStart());
  if (start && io.useOwnStartCache) ownStart = start; // Only this same process's own immutable creation token is cached.
  const owner = { pid: process.pid, token, createdAt: Date.now(), ...publisherIdentity(process.platform, start) };
  let observedOwner;
  let verifiedLive;
  let tried = false;
  let contended = false;
  let waitingForOwner = false;
  let tookOverStale = false;
  let enoentRetries = 0;
  const acquireStartedAt = io.now();
  for (;;) {
    if (tried) check();
    else throwIfStopped(io.signal);
    tried = true;
    // Once occupied, poll the owner read-only until it leaves. Only a
    // successful exclusive publication can enter the callback.
    if (!waitingForOwner) {
      try { publish(lock, owner); break; } catch (e) {
        contended = true;
        if (e.code === 'ENOENT') {
          check();
          prepareDirectory();
          if (enoentRetries++ > 0) yield io.pause(15, true);
          continue;
        }
        enoentRetries = 0;
        if (e.code !== 'EEXIST') { yield* retry(e); continue; }
        waitingForOwner = true;
      }
    }
    check();
    let other;
    try { other = readOwner(lock); lockIncompleteUntil = undefined; } catch (e) {
      if (e.code === 'ENOENT') { lockIncompleteUntil = undefined; waitingForOwner = false; verifiedLive = undefined; continue; }
      yield* retry(e, 'lock'); continue;
    }
    if (typeof other.token === 'string' && pendingRelease.get(lock) === other.token) {
      try { clean(lock, other.token); continue; } catch {}
      yield io.pause(15, true); continue;
    }
    // Most foreign writers finish inside one retry interval. Wait once before starting an OS
    // creation-time query; this observation never licenses removal or caches a PID's identity.
    if (typeof other.token === 'string' && other.token !== observedOwner && other.pid !== process.pid && processAlive(other.pid)) {
      observedOwner = other.token; verifiedLive = undefined; yield io.pause(15, true); continue;
    }
    const otherKey = other.pid !== process.pid ? ownerIdentityKey(other) : null;
    if (otherKey && verifiedLive && verifiedLive.key === otherKey && io.now() < verifiedLive.nextProbeAt && processAlive(other.pid)) {
      yield io.pause(15, true); continue;
    }
    let verified = false;
    const probeState = { reason: null };
    const evidence = otherKey && io.probeWhileHeld
      ? { start: () => io.probeWhileHeld(lock, other, probeState), onVerified: () => { verified = true; } }
      : { ...io, onVerified: () => { verified = true; } };
    if (yield* alive(other, evidence)) {
      if (otherKey && verified) verifiedLive = { key: otherKey, nextProbeAt: io.now() + FOREIGN_PROBE_INTERVAL_MS };
      if (probeState.reason === 'enoent') { waitingForOwner = false; verifiedLive = undefined; continue; }
      if (probeState.reason === 'owner_changed' || probeState.reason === 'dead' || probeState.reason === 'stopped') continue;
      yield io.pause(15, true); continue;
    }
    verifiedLive = undefined;
    check();
    try { publish(guard, owner); } catch (e) {
      if (e.code === 'ENOENT') {
        check();
        prepareDirectory();
        waitingForOwner = false;
        if (enoentRetries++ > 0) yield io.pause(15, true);
        continue;
      }
      enoentRetries = 0;
      if (e.code !== 'EEXIST') { yield* retry(e, 'guard'); continue; }
      let guardian;
      try { guardian = readOwner(guard); guardIncompleteUntil = undefined; } catch (e) { if (e.code === 'ENOENT') { guardIncompleteUntil = undefined; continue; } yield* retry(e, 'guard'); continue; }
      if (typeof guardian.token === 'string' && pendingRelease.get(guard) === guardian.token) {
        try { clean(guard, guardian.token); continue; } catch {}
        yield io.pause(15, true); continue;
      }
      if (!(yield* alive(guardian, io))) {
        let currentGuard;
        try { currentGuard = readOwner(guard); guardIncompleteUntil = undefined; } catch (e) {
          if (e.code === 'ENOENT') { guardIncompleteUntil = undefined; continue; }
          yield* retry(e, 'guard'); continue;
        }
        if (ownerIdentityKey(currentGuard) !== ownerIdentityKey(guardian)) continue;
        let currentLock;
        try { currentLock = readOwner(lock); lockIncompleteUntil = undefined; } catch (e) {
          if (e.code === 'ENOENT') { lockIncompleteUntil = undefined; waitingForOwner = false; verifiedLive = undefined; continue; }
          yield* retry(e, 'lock'); continue;
        }
        if (ownerIdentityKey(currentLock) !== ownerIdentityKey(other)) continue;
        emitLockDiag({
          comp: 'store', lvl: 'error', op: 'rpc', phase: 'lock', ok: false,
          ms: elapsedFrom(startedAt), reason: 'state_unavailable',
          err_code: 'LOCK_RECOVERY_INTERRUPTED', detail: 'lock_recovery_interrupted',
        }, io.stateDir);
        throw failure('Bridge lock recovery was interrupted. Quit all apps, stop all bridge servers and installers, back up the complete state and follow the offline lock recovery steps in docs/REFERENCE.md.', 'state_unavailable', { code: 'LOCK_RECOVERY_INTERRUPTED' });
      }
      yield io.pause(15, true); continue;
    }
    try {
      for (;;) {
        try {
          const current = readOwner(lock);
          lockIncompleteUntil = undefined;
          if (!(yield* alive(current, io))) {
            // The async proof yielded; check that it still names this complete lock immediately
            // before unlinking. The recovery guard excludes simultaneous stale-owner reapers.
            if (JSON.stringify(readOwner(lock)) === JSON.stringify(current)) {
              fs.unlinkSync(lock);
              waitingForOwner = false;
              tookOverStale = true;
              emitLockDiag({
                comp: 'store', lvl: 'warn', op: 'rpc', phase: 'lock', ok: true,
                ms: elapsedFrom(startedAt), detail: 'stale_lock_takeover',
              }, io.stateDir);
            }
          }
          break;
        } catch (e) { if (e.code === 'ENOENT') { lockIncompleteUntil = undefined; break; } yield* retry(e, 'lock'); }
      }
    } finally { yield* release(guard, token, io); }
  }
  if (contended && !tookOverStale) {
    const acquireMs = elapsedFrom(acquireStartedAt);
    if (acquireMs >= 500) {
      emitLockDiag({
        comp: 'store', lvl: 'warn', op: 'rpc', phase: 'lock', ok: true,
        ms: acquireMs, detail: 'lock_contended',
      }, io.stateDir);
    }
  }
  try { throwIfStopped(io.signal); return yield callback(); } finally { yield* release(lock, token, io); }
}

const mono = () => performance.now();
function policy(async, { signal, now = mono, waitMs = 5000, probe, stateDir, settle = false } = {}) {
  const t0 = now();
  const signalDeadline = deadlineOf(signal);
  let until;
  let deadlineBinding;
  if (now === mono) {
    const waitUntil = t0 + waitMs;
    until = Math.min(waitUntil, signalDeadline ?? Infinity);
    deadlineBinding = signalDeadline !== undefined && signalDeadline <= until;
  } else {
    const rem = signalDeadline === undefined ? Infinity : signalDeadline - mono();
    until = t0 + Math.min(waitMs, rem);
    deadlineBinding = signalDeadline !== undefined && rem <= waitMs;
  }
  const useOwnStartCache = !probe;
  const remaining = () => Math.max(0, until - now());
  const monoUntil = (maxMs = Infinity) => {
    if (now === mono) {
      return Number.isFinite(maxMs) ? Math.min(until, mono() + Math.max(0, maxMs)) : until;
    }
    return Math.min(signalDeadline ?? Infinity, mono() + Math.max(0, Math.min(maxMs, remaining())));
  };
  return {
    signal,
    now,
    until,
    deadlineBinding,
    stateDir,
    useOwnStartCache,
    ownStart: probe
      ? () => probe(process.pid, 2500)
      : async
        ? () => resolveOwnStartAsync({ signal, remaining: remaining(), settle })
        : () => resolveOwnStartSync(remaining()),
    start: probe ?? (async ? (pid, maxMs = Infinity) => asyncStart(pid, { signal, until: monoUntil(maxMs) }) : pid => syncStart(pid, remaining())),
    probeWhileHeld: async ? (file, owner, state) => probeWhileHeld(file, owner, { signal, remaining, until: now === mono ? until : monoUntil, probe }, state) : null,
    pause: async ? (ms, cancellable) => delay(ms, undefined, { signal: cancellable ? signal : undefined }).catch(error => { if (cancellable) throwIfStopped(signal); throw error; })
      : ms => Atomics.wait(sleep, 0, 0, ms),
  };
}
export function withStateLock(directory, callback, options) {
  const steps = transaction(directory, callback, policy(false, options));
  let state = steps.next(); while (!state.done) state = steps.next(state.value);
  return state.value;
}
export async function withStateLockAsync(directory, callback, options) {
  const steps = transaction(directory, callback, policy(true, options));
  let state = steps.next();
  while (!state.done) {
    let value; try { value = await state.value; } catch (e) { state = steps.throw(e); continue; }
    state = steps.next(value);
  }
  return state.value;
}
