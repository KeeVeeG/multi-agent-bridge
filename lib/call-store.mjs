// MCP-facing storage operations. Even a 1.0 writer must see every reservation in state.json;
// keep that authoritative projection, but parse and replace large snapshots off the control loop.
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import * as store from './store.mjs';
import { failure, outcome } from './outcome.mjs';
import { remainingMs, throwIfStopped, waitForSettlement } from './call-time.mjs';
import { isWindowsSharingError, syncParentDirSync } from './state-files.mjs';

let worker, startup, workerFailure, sequence = 0;
const jobs = new Map();
const largeBytes = 512 * 1024;
export function warmLedgerWorker() {
  if (workerFailure) return Promise.reject(workerFailure);
  if (startup) return startup;
  const running = new Worker(new URL('./ledger-worker.mjs', import.meta.url), { execArgv: [] });
  worker = running;
  startup = new Promise((resolve, reject) => {
    running.on('message', message => {
      if (message.ready) { if (!jobs.size) running.unref(); resolve(); return; }
      const job = jobs.get(message.id); if (!job) return;
      jobs.delete(message.id);
      if (message.error) job.reject(Object.assign(new Error(message.error.message), message.error)); else job.resolve(message.value);
      if (!jobs.size) running.unref();
    });
    const lost = () => {
      if (worker !== running) return;
      // A replacement would import whatever code the installer last wrote, not this server's version.
      workerFailure = failure('The storage worker stopped. Restart this bridge server and inspect saved deliveries before trying a send.', 'state_unavailable');
      const error = workerFailure; reject(error);
      for (const job of jobs.values()) job.reject(error);
      jobs.clear(); worker = startup = undefined;
    };
    running.on('error', lost); running.on('exit', lost);
  });
  return startup;
}
function large(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size >= largeBytes;
  } catch (e) {
    // Only an initially missing file may still be absent at lookup time.
    if (e.code === 'ENOENT') return undefined;
    if (isWindowsSharingError(e)) return false;
    throw e;
  }
}
async function offThread(method, args, signal) {
  await warmLedgerWorker(); throwIfStopped(signal);
  const activeWorker = worker;
  if (!activeWorker) {
    throw workerFailure ?? failure('The storage worker stopped. Restart this bridge server and inspect saved deliveries before trying a send.', 'state_unavailable');
  }
  const id = ++sequence;
  // A queued worker cannot handle an abort message during parsing/serialization. Share the
  // cancellation bit so it can refuse the rename itself, without releasing the real lock early.
  const stop = signal && new Int32Array(new SharedArrayBuffer(4));
  const abort = () => Atomics.store(stop, 0, 1);
  const until = Number(process.hrtime.bigint()) / 1e6 + remainingMs(signal);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      jobs.set(id, { resolve, reject });
      try {
        activeWorker.ref();
        activeWorker.postMessage({ id, method, args, stop, until });
      } catch (error) {
        jobs.delete(id);
        if (!jobs.size) { try { activeWorker.unref(); } catch {} }
        reject(error);
      }
    });
  } catch (e) { throwIfStopped(signal); throw e; }
  finally { signal?.removeEventListener('abort', abort); }
}

/** Atomic replacement, including interruptible sharing-violation waits. Never rerun a callback. */
export async function saveJson(file, state, { signal, check = () => throwIfStopped(signal), reserve } = {}) {
  check();
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, store.encodeState(state, { reserve }), { flag: 'wx', mode: 0o600, flush: true });
    const until = performance.now() + 1000;
    for (;;) {
      check();
      try { fs.renameSync(tmp, file); break; } catch (error) {
        check();
        if (!isWindowsSharingError(error) || performance.now() >= until) throw error;
        await delay(15, undefined, { signal }).catch(e => { throwIfStopped(signal); throw e; });
      }
    }
    syncParentDirSync(file);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}
const unlocked = (_, fn) => fn();
export function createSession(input, signal) {
  return store.createSession(input, { lock: (s, fn) => store.withStateLockAsync(s.dir, fn, { signal }), save: (file, state) => saveJson(file, state, { signal }) });
}
export function routedRecord(owner, route, id, signal) {
  throwIfStopped(signal);
  const offload = large(store.ledgerAt(owner).stateFile);
  return offload ? offThread('routedRecord', [owner, route, id], signal)
    : store.routedRecord(owner, route, id, { observed: offload !== undefined });
}
export function lookupMessage(owner, draft, { signal } = {}) {
  throwIfStopped(signal);
  const offload = large(store.ledgerAt(owner).stateFile);
  return offload ? offThread('lookup', [owner, draft], signal)
    : store.lookupMessage(owner, draft, { observed: offload !== undefined });
}
const pauseOrderRetry = async (ms, signal) => {
  throwIfStopped(signal);
  await delay(ms, undefined, { signal }).catch(e => { throwIfStopped(signal); throw e; });
  throwIfStopped(signal);
};
export function recordMessage(session, input, { signal } = {}) {
  return store.withStateLockAsync(session.dir, async () => {
    const order = input.reconcileOnly ? undefined : await store.allocateOrder(session, {
      lock: store.withStateLockAsync,
      save: saveJson,
      signal,
      pause: pauseOrderRetry,
    });
    throwIfStopped(signal);
    return large(session.stateFile) ? offThread('record', [session, input, order], signal)
      : store.recordMessage(session, input, { peek: false, lock: unlocked, order, save: (file, state, options) => saveJson(file, state, { ...options, signal }) });
  }, { signal });
}
export function finishMessage(session, id, result) {
  // Do not abandon a known terminal outcome because the client disconnected. Only the state write
  // is attempted; it cannot touch either transport again.
  return store.withStateLockAsync(session.dir, () => large(session.stateFile)
    ? offThread('finish', [session, id, result])
    : store.finishMessage(session, id, result, { lock: unlocked, save: saveJson }), { settle: true });
}
export function listMessages(session, limit, from, signal) {
  throwIfStopped(signal);
  if (large(session.stateFile)) return offThread('list', [session, limit, from], signal);
  const issues = []; const rows = store.getMessages(session, limit, undefined, from, issues);
  return { rows, issues };
}

// At capacity refuse new reservations instead of forgetting an outcome which storage has not taken.
const deferred = new Map();
const storedAttempt = (session, record, signal) => routedRecord({ stateDir: path.dirname(session.dir), threadId: session.threadId }, record.route, record.id, signal);
let drainTimer, draining = false;
function scheduleDrain(ms = 1000) {
  if (drainTimer || draining || !deferred.size) return;
  drainTimer = setTimeout(async () => {
    drainTimer = undefined; draining = true;
    try {
      // Only terminal metadata is repaired. No send API is involved; repeated failures rotate to the back.
      for (const [key, pending] of [...deferred].slice(0, 4)) {
        try {
          const prior = await storedAttempt(pending.session, pending.record);
          if (prior) await repairSettlement(pending.session, prior);
        } catch { /* keep the outcome until the exact reservation can be verified */ }
        if (deferred.get(key) === pending) { deferred.delete(key); deferred.set(key, pending); }
      }
    } finally { draining = false; scheduleDrain(); }
  }, ms); drainTimer.unref();
}
function canonicalStateFile(file) {
  const resolved = path.resolve(file);
  const dir = path.dirname(resolved);
  let canonicalDir;
  try { canonicalDir = fs.realpathSync.native(dir); }
  catch { canonicalDir = dir; }
  const normalized = path.join(canonicalDir, path.basename(resolved));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
const pendingKey = (session, route, id) => JSON.stringify([
  canonicalStateFile(session.stateFile || path.join(session.dir, 'state.json')),
  route,
  id,
]);
export function retainSettlement(session, record, terminal) {
  deferred.set(pendingKey(session, record.route, record.id), { session, record, terminal: { ...terminal, attemptId: record.attemptId } });
  scheduleDrain();
}
export function checkSettlementCapacity() {
  if (deferred.size >= 256) throw failure('Bridge storage has unsaved delivery receipts. Restore write access and inspect the pending deliveries before sending.', 'state_unavailable');
}
const projectSaved = saved => {
  const interrupted = store.interruptedSend(saved);
  return { ...saved, status: interrupted ? 'uncertain' : saved.status, interrupted, retryable: store.retryableFailure(saved) };
};
export async function repairSettlement(session, prior, signal) {
  if (!session || !prior) return prior;
  const key = pendingKey(session, prior.route, prior.id), pending = deferred.get(key);
  if (!pending) return prior;
  const clear = () => { if (deferred.get(key) === pending) deferred.delete(key); };
  if (pending.record.attemptId !== prior.attemptId) {
    // The lookup may predate a retry. Only a fresh read can retire a different attempt's receipt.
    const saved = await storedAttempt(session, prior, signal);
    if (!saved) throw failure('The prior reservation is no longer present. Inspect the recipient and sender history.', 'prior_uncertain');
    prior = projectSaved(saved);
  }
  if (pending.record.attemptId !== prior.attemptId || !['sending','uncertain'].includes(prior.status)) { clear(); return prior; }
  async function repair() {
    try {
      const repaired = await finishMessage(session, prior.id, pending.terminal); clear();
      return projectSaved(repaired);
    } catch { /* a competing settlement can win a rename */ }
    // A detached settlement or another inspector may have committed while this repair waited for the lock.
    try {
      const saved = await storedAttempt(session, prior);
      if (saved && (saved.attemptId !== prior.attemptId || !['sending', 'uncertain'].includes(saved.status) || saved.status === pending.terminal.status)) {
        clear();
        return projectSaved(saved);
      }
    } catch { /* keep the positive transport evidence below */ }
    throw new Error();
  }
  try { return await (signal ? waitForSettlement(repair(), signal) : repair()); }
  catch {
    if (pending.terminal.status === 'failed') throw Object.assign(new Error('This attempt sent nothing, but its receipt still cannot be saved. Restore write access and inspect list_deliveries before retrying.'),
      { outcome: outcome(pending.terminal.reason, { record: prior, retry: 'inspect' }) });
    if (pending.terminal.status === 'submitted') throw failure('The message was submitted, but its receipt is not yet confirmed saved. Do not send it again. If this persists, restore write access before checking the record.', 'settlement_failed', { outcome: outcome('settlement_failed', { record: prior }) });
    return { ...prior, ...pending.terminal, retryable: false, interrupted: false };
  }
}
