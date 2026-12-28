// Time policy for one bridge tool call (D02): a single deadline on the monotonic clock,
// one retry helper for read-only inquiries, and a gate that every transport write passes.
import { performance } from 'node:perf_hooks';

/** One deadline per tool call, measured from MCP receipt, queue time included. Codex's default tool
 * timeout is 60 s and its clock starts before ours; the margin keeps every write and its reply inside it. */
export const CALL_DEADLINE_MS = 55_000;
/** No new transport write starts with less time left than this, so its reply can still arrive in time. */
export const WRITE_RESERVE_MS = 5_000;
/** Read-only inquiries (identity probes, route probes): up to 3 attempts of 15 s, within the deadline. */
export const INQUIRY_ATTEMPTS = 3;
export const INQUIRY_ATTEMPT_MS = 15_000;

const now = () => performance.now();
// Deadline (monotonic ms) of each call signal and of the attempt signals derived from it.
const deadlines = new WeakMap();
// Lightweight per-call phase & timing metadata keyed by root call signal.
const callStates = new WeakMap();
const rootSignals = new WeakMap();
// Per-attempt signal metadata: maps attempt.signal to its binding call-deadline signal, or null for non-binding attempts.
const attemptSignals = new WeakMap();

const PHASE_LABELS = Object.freeze({
  caller: 'caller verification',
  lookup: 'delivery lookup',
  route: 'route discovery',
  precheck: 'pre-write verification',
  reserve: 'ledger reservation',
  dispatch: 'message dispatch',
  settle: 'receipt settlement',
});

function rootSignalOf(signal) {
  let current = signal;
  while (current && rootSignals.has(current)) current = rootSignals.get(current);
  return current;
}

function formatSeconds(ms) {
  return (Math.max(0, ms) / 1000).toFixed(1);
}

/** Record the active bridge call phase on the root call signal for deadline diagnostics. */
export function setCallPhase(signal, phase) {
  if (!signal) return;
  const root = rootSignalOf(signal);
  const nextPhase = typeof phase === 'string' && phase ? phase : undefined;
  const state = callStates.get(root);
  if (state) {
    state.phase = nextPhase;
  } else if (nextPhase) {
    callStates.set(root, { startedAt: now(), deadlineMs: CALL_DEADLINE_MS, phase: nextPhase });
  }
}

export function callPhaseOf(signal) {
  return signal ? callStates.get(rootSignalOf(signal))?.phase : undefined;
}

export class CallDeadlineError extends Error {
  constructor(signalOrOptions) {
    let phase;
    let elapsedMs;
    let deadlineMs = CALL_DEADLINE_MS;
    if (signalOrOptions && typeof signalOrOptions === 'object') {
      const root = rootSignalOf(signalOrOptions);
      const ownState = callStates.get(signalOrOptions);
      const rootState = callStates.get(root);
      const timingState = ownState ?? rootState;
      if (timingState || rootState) {
        phase = rootState?.phase ?? ownState?.phase;
        deadlineMs = timingState?.deadlineMs ?? CALL_DEADLINE_MS;
        elapsedMs = Math.max(0, now() - timingState.startedAt);
      } else {
        if (typeof signalOrOptions.phase === 'string' && signalOrOptions.phase) {
          phase = signalOrOptions.phase;
        }
        if (Number.isFinite(signalOrOptions.elapsedMs)) elapsedMs = Math.max(0, signalOrOptions.elapsedMs);
        if (Number.isFinite(signalOrOptions.deadlineMs)) deadlineMs = signalOrOptions.deadlineMs;
      }
    }
    const limitSec = Number.isInteger(deadlineMs / 1000) ? String(deadlineMs / 1000) : formatSeconds(deadlineMs);
    const message = phase
      ? `The bridge call reached its ${limitSec} s time limit during ${PHASE_LABELS[phase] ?? phase}${elapsedMs !== undefined ? ` (elapsed ${formatSeconds(elapsedMs)} s)` : ''}.`
      : `The bridge call reached its ${limitSec} s time limit.`;
    super(message);
    this.name = 'TimeoutError';
    this.code = 'BRIDGE_DEADLINE';
    this.reason = 'deadline';
    this.deadlineMs = deadlineMs;
    if (phase) this.phase = phase;
    if (elapsedMs !== undefined) this.elapsedMs = Math.round(elapsedMs);
  }
}

/** One attempt of an inquiry ran out of its own time; another attempt may still succeed. */
class AttemptTimeoutError extends Error {
  constructor() {
    super('The check did not finish in time.');
    this.name = 'TimeoutError';
    this.code = 'ATTEMPT_TIMEOUT';
    this.transient = true;
  }
}

export function cancelledError(message = 'Bridge request was cancelled.') {
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORT_ERR' });
}

export const isCancelledError = error => error?.code === 'ABORT_ERR' || error?.name === 'AbortError';

// Some transport checks deliberately recognize only a raw abort, not a call deadline or its reason.
export function throwIfAborted(signal, message) {
  if (signal?.aborted) throw cancelledError(message);
}

/** The error that explains why a signal stopped: the call deadline, an attempt timeout, or cancellation. */
export function stopError(signal) {
  const reason = signal?.reason;
  if (reason?.code === 'BRIDGE_OUTPUT_BUSY') return reason;
  if (reason?.code === 'BRIDGE_DEADLINE') {
    const target = attemptSignals.get(signal) ?? signal;
    return reason instanceof CallDeadlineError
      ? new CallDeadlineError({
          phase: reason.phase,
          elapsedMs: reason.elapsedMs,
          deadlineMs: reason.deadlineMs ?? callStates.get(target)?.deadlineMs ?? callStates.get(rootSignalOf(target))?.deadlineMs,
        })
      : new CallDeadlineError(target);
  }
  if (reason?.code === 'ATTEMPT_TIMEOUT') return new AttemptTimeoutError();
  return cancelledError();
}

export function deadlineOf(signal) {
  return signal ? deadlines.get(signal) : undefined;
}

/** Milliseconds left before the call deadline; Infinity for a signal without one. */
export function remainingMs(signal) {
  const deadline = deadlineOf(signal);
  return deadline === undefined ? Infinity : deadline - now();
}

/** Throw when the call was cancelled or its deadline passed, even if the deadline timer has not run yet. */
export function throwIfStopped(signal) {
  if (signal?.aborted) throw stopError(signal);
  const deadline = deadlineOf(signal);
  if (deadline !== undefined && now() >= deadline) {
    if (attemptSignals.has(signal)) {
      const bindingParent = attemptSignals.get(signal);
      throw bindingParent ? new CallDeadlineError(bindingParent) : new AttemptTimeoutError();
    }
    throw new CallDeadlineError(signal);
  }
}

/** Start the clock of one tool call. `cancelSignal` carries the client's cancellation. */
export function startCall({ cancelSignal, deadlineMs = CALL_DEADLINE_MS, startedAt = now() } = {}) {
  const controller = new AbortController();
  const parentDeadline = deadlineOf(cancelSignal);
  const safeMs = Math.max(0, deadlineMs);
  const rawDeadline = startedAt + safeMs;
  const parentBinds = parentDeadline !== undefined && parentDeadline <= rawDeadline;
  const deadline = parentBinds ? parentDeadline : rawDeadline;
  const parentBinding = !parentBinds ? null
    : attemptSignals.has(cancelSignal) ? attemptSignals.get(cancelSignal) : cancelSignal;
  deadlines.set(controller.signal, deadline);
  callStates.set(controller.signal, { startedAt, deadlineMs: safeMs, phase: undefined });
  if (parentBinds) attemptSignals.set(controller.signal, parentBinding);
  if (cancelSignal && (rootSignals.has(cancelSignal) || callStates.has(cancelSignal))) {
    rootSignals.set(controller.signal, rootSignalOf(cancelSignal));
  }
  if (cancelSignal?.aborted) {
    controller.abort(cancelSignal.reason ?? cancelledError());
    return {
      signal: controller.signal,
      deadline,
      cancel() {},
      dispose() {},
    };
  }
  if (parentBinds && now() >= parentDeadline) {
    controller.abort(parentBinding ? new CallDeadlineError(parentBinding) : new AttemptTimeoutError());
    return {
      signal: controller.signal,
      deadline,
      cancel() {},
      dispose() {},
    };
  }
  let disposed = false;
  let timer = null;
  let onCancel = null;
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    timer = null;
    if (onCancel) cancelSignal?.removeEventListener('abort', onCancel);
    onCancel = null;
  }
  onCancel = () => {
    dispose();
    controller.abort(cancelSignal.reason ?? cancelledError());
  };
  cancelSignal?.addEventListener('abort', onCancel, { once: true });
  timer = setTimeout(() => {
    dispose();
    controller.abort(parentBinds
      ? (parentBinding ? new CallDeadlineError(parentBinding) : new AttemptTimeoutError())
      : new CallDeadlineError(controller.signal));
  }, Math.ceil(Math.max(0, deadline - now())));
  timer.unref?.();
  return {
    signal: controller.signal,
    deadline,
    cancel(reason) {
      dispose();
      controller.abort(reason ?? cancelledError());
    },
    dispose,
  };
}

/**
 * Create a timerless AbortSignal that inherits `parentSignal`'s call deadline/phase metadata
 * and aborts immediately when either `parentSignal` or `cancelSignal` aborts.
 */
export function linkCallSignal(parentSignal, cancelSignal) {
  const controller = new AbortController();
  if (parentSignal) {
    const parentDeadline = deadlines.get(parentSignal);
    if (parentDeadline !== undefined) deadlines.set(controller.signal, parentDeadline);
    rootSignals.set(controller.signal, rootSignalOf(parentSignal));
    if (attemptSignals.has(parentSignal)) {
      attemptSignals.set(controller.signal, attemptSignals.get(parentSignal));
    } else if (callStates.has(parentSignal)) {
      attemptSignals.set(controller.signal, parentSignal);
    }
  }
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason ?? cancelledError());
    return { signal: controller.signal, dispose() {} };
  }
  if (cancelSignal?.aborted) {
    controller.abort(cancelSignal.reason ?? cancelledError());
    return { signal: controller.signal, dispose() {} };
  }
  let disposed = false;
  let onParent = null;
  let onCancel = null;
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (onParent) parentSignal?.removeEventListener('abort', onParent);
    if (onCancel) cancelSignal?.removeEventListener('abort', onCancel);
    onParent = null;
    onCancel = null;
  }
  if (parentSignal) {
    onParent = () => {
      dispose();
      controller.abort(parentSignal.reason ?? cancelledError());
    };
    parentSignal.addEventListener('abort', onParent, { once: true });
  }
  if (cancelSignal && cancelSignal !== parentSignal) {
    onCancel = () => {
      dispose();
      controller.abort(cancelSignal.reason ?? cancelledError());
    };
    cancelSignal.addEventListener('abort', onCancel, { once: true });
  }
  return { signal: controller.signal, dispose };
}

/** A signal with a deadline unchanged, or a new call clock for callers (library use, tests) that bring none. */
export function ensureCall(signal) {
  if (deadlineOf(signal) !== undefined) return { signal, dispose() {} };
  return startCall({ cancelSignal: signal });
}

/** Called immediately before every transport write: a cancelled call, or one without time left for
 * the write and its reply, never writes. */
export function beforeWrite(signal) {
  throwIfStopped(signal);
  const leftMs = remainingMs(signal);
  if (leftMs < WRITE_RESERVE_MS) {
    const phase = callPhaseOf(signal);
    const suffix = phase
      ? ` (Phase: ${PHASE_LABELS[phase] ?? phase}; ${formatSeconds(leftMs)} s remaining, ${WRITE_RESERVE_MS / 1000} s write reserve required.)`
      : ` (${formatSeconds(leftMs)} s remaining, ${WRITE_RESERVE_MS / 1000} s write reserve required.)`;
    throw Object.assign(new CallDeadlineError(attemptSignals.get(signal) ?? signal), {
      message: `The bridge call ran out of time before the message was written.${suffix}`,
    });
  }
}

function abortPromise(signal, yieldOnAttemptTimeout = 0) {
  let onAbort;
  let cancelled = false;
  const promise = new Promise((_, reject) => {
    onAbort = () => {
      const err = stopError(signal);
      if (yieldOnAttemptTimeout > 0 && signal.reason?.code === 'ATTEMPT_TIMEOUT') {
        let chain = Promise.resolve();
        for (let i = 0; i < yieldOnAttemptTimeout; i++) chain = chain.then(() => {});
        chain.then(() => { if (!cancelled) reject(err); });
        return;
      }
      reject(err);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return { promise, dispose: () => { cancelled = true; signal.removeEventListener('abort', onAbort); } };
}

/**
 * Run a read-only, repeatable step (class (a)) with bounded attempts. Each attempt gets its own
 * signal, aborted at min(attempt limit, call deadline, optional budget); the helper returns at that
 * moment even if the step ignores it. Only a timed-out attempt or an error marked `transient` is
 * retried. When the attempts or the time run out, the last error is thrown with `inconclusive`.
 * Cancellation and the call deadline always win over a step's own result.
 */
export async function inquire(step, { signal, attempts = INQUIRY_ATTEMPTS, attemptMs = INQUIRY_ATTEMPT_MS, until, onTransient } = {}) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    throwIfStopped(signal);
    const cap = Array.isArray(attemptMs) ? attemptMs[Math.min(attempt, attemptMs.length) - 1] : attemptMs;
    const t = now();
    const signalDeadline = deadlineOf(signal);
    const rem = signalDeadline === undefined ? Infinity : signalDeadline - t;
    const budgetLeft = until === undefined ? Infinity : until - t;
    const limit = Math.min(cap, rem, budgetLeft);
    if (!(limit >= 1)) {
      // No time left for another attempt: that is the call's deadline unless a smaller budget ran out.
      if (rem < 1) {
        const parentBinding = attemptSignals.has(signal) ? attemptSignals.get(signal) : signal;
        if (parentBinding) throw new CallDeadlineError(parentBinding);
        throw new AttemptTimeoutError();
      }
      break;
    }
    const deadlineBinding = signalDeadline !== undefined && rem <= cap && rem <= budgetLeft;
    const bindingParent = !deadlineBinding ? null
      : attemptSignals.has(signal) ? attemptSignals.get(signal) : signal;
    const controller = new AbortController();
    deadlines.set(controller.signal, deadlineBinding ? signalDeadline : Math.min(t + limit, signalDeadline ?? Infinity));
    attemptSignals.set(controller.signal, bindingParent);
    if (signal) rootSignals.set(controller.signal, rootSignalOf(signal));
    const onParent = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onParent, { once: true });
    if (signal?.aborted) onParent();
    const timer = setTimeout(
      () => controller.abort(bindingParent ? new CallDeadlineError(bindingParent) : new AttemptTimeoutError()),
      Math.ceil(limit),
    );
    const stopped = abortPromise(controller.signal, 12);
    stopped.promise.catch(() => {});
    try {
      const work = Promise.resolve(step({ signal: controller.signal, attempt, timeoutMs: limit }));
      work.catch(() => {});
      const result = await Promise.race([work, stopped.promise]);
      throwIfStopped(signal);
      if (controller.signal.reason?.code === 'BRIDGE_DEADLINE') throw stopError(controller.signal);
      if (now() >= deadlineOf(controller.signal)) {
        if (bindingParent) throw new CallDeadlineError(bindingParent);
        throw new AttemptTimeoutError();
      }
      return result;
    } catch (error) {
      if (error?.reason === 'access_denied') throw error;
      throwIfStopped(signal);
      if (controller.signal.reason?.code === 'BRIDGE_DEADLINE') throw stopError(controller.signal);
      if (typeof error?.reason === 'string' &&
          !['route_unverified', 'deadline', 'cancelled'].includes(error.reason) &&
          !isCancelledError(error) &&
          !['DESKTOP_TIMEOUT', 'DAEMON_TIMEOUT', 'ATTEMPT_TIMEOUT', 'BRIDGE_DEADLINE'].includes(error?.code) &&
          error?.transient !== true) {
        throw error;
      }
      const timedOut = now() >= deadlineOf(controller.signal) || controller.signal.reason?.code === 'ATTEMPT_TIMEOUT';
      // Some read adapters reject with an unclassified AbortError as soon
      // as their attempt signal fires. Keep explicit transport decisions.
      last = error;
      if (timedOut && error?.wrote === true && error.transient !== true) {
        error.inconclusive = true;
        throw error;
      }
      if (timedOut && typeof error?.transient !== 'boolean') {
        last = new AttemptTimeoutError();
        if (typeof error?.wrote === 'boolean') last.wrote = error.wrote;
      }
      if (last?.transient === false) {
        if (timedOut || last.code === 'DESKTOP_TIMEOUT' || last.code === 'ATTEMPT_TIMEOUT') {
          last.inconclusive = true;
        }
        throw last;
      }
      if (last?.transient !== true) throw last;
      onTransient?.(last); // Includes monotonic expiry even if the attempt timer could not run.
    } finally {
      clearTimeout(timer);
      stopped.dispose();
      signal?.removeEventListener('abort', onParent);
    }
  }
  throwIfStopped(signal);
  const error = last ?? new AttemptTimeoutError();
  error.inconclusive = true;
  throw error;
}

// Disk settlement is independent of client cancellation; only the client wait has a short budget.
// A late completion is observed by the durable ledger/retained-receipt reconciler, never by retrying a write.
export async function waitForSettlement(work, signal) {
  const end = Math.max(0, Math.min(1000, remainingMs(signal) - 100));
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Delivery receipt settlement is pending.')), end); })]);
  } finally { clearTimeout(timer); }
}
export const monotonicNow = now;
