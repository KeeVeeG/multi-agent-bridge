// Codex sessions can register with the local Codex app-server daemon. Its
// control socket speaks WebSocket and is only reachable through
// `codex app-server proxy` (the socket's ACL blocks direct Node access).
// This module never starts the daemon, never resumes a thread, and never uses a shell.
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { FrameDecoder, encodeClose, encodePong, encodeText, upgradeRequest } from './ws-jsonrpc.mjs';
import { readEnv, resolveCodexExecutable } from './binary.mjs';
import { beforeWrite, isCancelledError, monotonicNow, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { scrubChildEnv } from '../../child-env.mjs';
import { classifyStderr, diagSpan, hashRef } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';

const runtimeVersion = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Callers first correlate by exact ID and ignore peer requests. All Codex methods used here return objects. */
export function rpcReplyKind(reply, requireVersion = false) {
  if ((requireVersion || Object.hasOwn(reply, 'jsonrpc')) && reply.jsonrpc !== '2.0') return null;
  const hasResult = Object.hasOwn(reply, 'result');
  const hasError = Object.hasOwn(reply, 'error');
  if (hasResult === hasError) return null;
  if (hasResult) return object(reply.result) ? 'result' : null;
  const error = reply.error;
  return object(error) && Number.isInteger(error.code) && typeof error.message === 'string' ? 'error' : null;
}

export function markDeliveryUnknown(error) {
  error.deliveryUnknown = true;
  error.message += ' The message may already have arrived.';
  return error;
}

export function unconfirmedReply(source, detail, error = new Error()) {
  error.message = `${source} could not confirm delivery${detail ? ` (${detail})` : ''}.`;
  return markDeliveryUnknown(error);
}

export class DaemonUnavailableError extends Error {
  constructor(message, { terminalUnavailable = false } = {}) {
    super(message); this.name = 'DaemonUnavailableError'; this.terminalUnavailable = terminalUnavailable;
  }
}

export const NOT_RUNNING_MESSAGE = 'No Codex daemon is running; `codex app-server daemon start` starts one. The bridge never starts it.';
const DAEMON_NOT_RUNNING_RE = /connection refused|no such file or directory|cannot find the (?:file|path)|os error (?:2|3|61|111|10050|10054|10061)\b/i;
const ACCESS_DENIED_STDERR_RE = /permission denied|access is denied|os error (?:5|13)\b/i;
/** An open proxy exited abnormally, or the server indicated an internal error, restart or temporary outage. */
export const ABNORMAL_CLOSE = 'DAEMON_ABNORMAL_CLOSE';
const CMD_SHIM_MESSAGE = 'MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex .exe, not a script or another file.';
// Node cannot spawn a .cmd/.bat shim without a shell, and this module never uses one.
const isDirectExecutable = executable => /\.exe$/i.test(executable);

// Accept the usual spellings of "off", so an opt-out is never silently ignored.
const DISABLED = /^(off|0|false|no|disabled?)$/i;
const disabledValue = env => {
  const value = String(readEnv(env, 'MULTI_AGENT_BRIDGE_DAEMON') ?? '').trim();
  return DISABLED.test(value) ? value : null;
};

function mergeChildEnv(base, override) {
  if (process.platform !== 'win32') return { ...base, ...override };
  const merged = {};
  const keysByUpper = new Map();
  const apply = source => {
    if (!source || typeof source !== 'object') return;
    for (const [key, value] of Object.entries(source)) {
      const upper = key.toUpperCase();
      const prev = keysByUpper.get(upper);
      if (prev !== undefined && prev !== key) delete merged[prev];
      keysByUpper.set(upper, key);
      merged[key] = value;
    }
  };
  apply(base);
  if (override && override !== base) apply(override);
  return merged;
}

// The injected command (tests) skips the kill switch and the .exe check.
const denied = () => failure('Access to the Codex daemon was denied. Check authorization before retrying.', 'access_denied');
const launchError = error => ['EPERM','EACCES'].includes(error?.code) ? denied() : new DaemonUnavailableError('The Codex executable could not be started.');
const unsafeNodeDebug = (effective, rawEnv) => hasUnsafeNodeDebug(process.env) || hasUnsafeNodeDebug(effective) || (rawEnv ? hasUnsafeNodeDebug(rawEnv) : false);
function resolveExecutable({ effective, rawEnv, command }) {
  if (unsafeNodeDebug(effective, rawEnv)) throw new DaemonUnavailableError(`Node debug tracing can expose private data. Restart the bridge and ${UNSAFE_NODE_DEBUG_ADVICE}`, { terminalUnavailable: true });
  if (command) return command;
  const disabled = disabledValue(effective);
  if (disabled !== null) {
    throw new DaemonUnavailableError(`Codex terminal support is disabled by MULTI_AGENT_BRIDGE_DAEMON=${disabled}.`, { terminalUnavailable: true });
  }
  const executable = resolveCodexExecutable({ env: effective });
  if (!executable) {
    if (readEnv(effective, 'MULTI_AGENT_BRIDGE_CODEX_BIN')) throw new DaemonUnavailableError('The configured Codex executable was not found. Correct or unset MULTI_AGENT_BRIDGE_CODEX_BIN.', { terminalUnavailable: true });
    throw new DaemonUnavailableError('The Codex executable was not found. Install the Codex CLI, or set MULTI_AGENT_BRIDGE_CODEX_BIN to the path of codex.exe.', { terminalUnavailable: true });
  }
  if (!isDirectExecutable(executable)) throw new DaemonUnavailableError(CMD_SHIM_MESSAGE, { terminalUnavailable: true });
  return process.platform === 'win32' && executable.length >= 248 ? path.toNamespacedPath(path.resolve(executable)) : executable;
}

const OPTIONAL_UNAVAILABLE = Symbol('daemonOptionalUnavailable');
const THREAD_NOT_FOUND = Symbol('daemonThreadNotFound');

// Class (b) default: one proxy start and handshake for a send; routing and listing pass their inquiry
// attempt's limit instead, and the call deadline bounds both.
export async function openDaemon({ env = process.env, command, args, signal, timeoutMs = 10000, optional = false } = {}) {
  throwIfStopped(signal);
  const opened = await diagSpan({
    comp: 'codex',
    phase: 'daemon_open',
    transport: 'daemon',
    cli_kind: 'codex',
    budget_ms: timeoutMs,
  }, async openSpan => {
    // The effective environment (for example CODEX_HOME) is the supplied one layered over the process's.
    const rawEnv = mergeChildEnv(process.env, env);
    const effective = scrubChildEnv(rawEnv);
    let executable;
    try {
      executable = resolveExecutable({ effective, rawEnv, command });
    } catch (error) {
      const openDetail = unsafeNodeDebug(effective, rawEnv) ? 'daemon_unsafe_debug'
        : (!command && disabledValue(effective) !== null) ? 'daemon_disabled'
        : 'daemon_bin_unavailable';
      if (optional && (openDetail === 'daemon_disabled' || openDetail === 'daemon_bin_unavailable')) {
        openSpan.annotate({ ok: true, lvl: 'debug', detail: openDetail });
        return { [OPTIONAL_UNAVAILABLE]: true, error };
      }
      openSpan.annotate({
        reason: error?.reason ?? 'route_unavailable',
        detail: openDetail,
      });
      throw error;
    }
    return new Promise((resolveOpen, rejectOpen) => {
      let child;
      try {
        child = spawn(executable, args ?? ['app-server', 'proxy'],
          { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: effective });
      } catch (error) {
        const err = launchError(error);
        openSpan.annotate({
          ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
          reason: err.reason ?? 'route_unavailable',
          detail: 'daemon_spawn_error',
        });
        rejectOpen(err);
        return;
      }
      const upgrade = upgradeRequest();
      const decoder = new FrameDecoder({ accept: upgrade.accept });
      const waiting = new Map();
      let nextId = 1;
      let opened = false;
      let closed = false, closeCause;
      let stdoutEnded = false;
      let endGraceTimer = null;
      let killTimer = null;
      let childExited = false;
      let exitedCode = null;
      let stderr = '';

      function clearKillTimer() {
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      }

      const openDeadline = monotonicNow() + timeoutMs;
      let connectTimer = null;

      const daemonTimeoutError = () => (opened
        ? Object.assign(new Error('Codex daemon did not answer before the local request timeout.'), { code: 'DAEMON_TIMEOUT' })
        : Object.assign(new DaemonUnavailableError('The Codex daemon did not answer the connection attempt.'), { code: 'DAEMON_TIMEOUT' }));

      function resolveStopped(sig, { rpcSpan, mutating = false, written = false } = {}) {
        if (!sig) return null;
        try {
          throwIfStopped(sig);
          return null;
        } catch (error) {
          if (error?.code === 'ATTEMPT_TIMEOUT') {
            if (rpcSpan) {
              rpcSpan.annotate({
                wrote: written,
                err_code: 'DAEMON_TIMEOUT',
                reason: mutating && written ? 'delivery_unconfirmed' : 'route_unverified',
                detail: 'daemon_rpc_timeout',
              });
            }
            if (!opened && !closed) {
              openSpan.annotate({ err_code: 'DAEMON_TIMEOUT', reason: 'route_unverified', detail: 'daemon_open_timeout' });
            }
            return daemonTimeoutError();
          }
          if (error?.code === 'BRIDGE_DEADLINE') {
            if (rpcSpan) {
              rpcSpan.annotate({
                wrote: written,
                err_code: 'BRIDGE_DEADLINE',
                reason: mutating && written ? 'delivery_unconfirmed' : 'deadline',
                detail: 'daemon_rpc_timeout',
              });
            }
            if (!opened && !closed) {
              openSpan.annotate({ err_code: 'BRIDGE_DEADLINE', reason: 'deadline', detail: 'daemon_open_timeout' });
            }
            return error;
          }
          return sig.aborted ? stopError(sig) : error;
        }
      }

      function fail(error, { resolveAsOptional = false } = {}) {
        if (closed) return;
        closed = true; closeCause = error;
        if (connectTimer !== null) { clearTimeout(connectTimer); connectTimer = null; }
        if (endGraceTimer) { clearTimeout(endGraceTimer); endGraceTimer = null; }
        signal?.removeEventListener('abort', onAbort);
        decoder.reset();
        try { child.stdin?.destroy(); } catch { /* closing */ }
        try { child.stdout?.destroy(); } catch { /* closing */ }
        try { child.stderr?.destroy(); } catch { /* closing */ }
        try { child.kill(); } catch { /* already exited */ }
        child.unref?.();
        if (process.platform !== 'win32' && !childExited && child.exitCode == null && child.signalCode == null) {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (!childExited && child.exitCode == null && child.signalCode == null) {
              try { child.kill('SIGKILL'); } catch { /* already exited */ }
            }
          }, 1500);
          killTimer.unref?.();
        }
        for (const entry of waiting.values()) {
          const copy = Object.assign(
            error instanceof DaemonUnavailableError ? new DaemonUnavailableError(error.message) : new Error(error.message),
            {
              name: error.name,
              code: error.code,
              reason: error.reason,
              ...(error.phase !== undefined ? { phase: error.phase } : {}),
              ...(error.elapsedMs !== undefined ? { elapsedMs: error.elapsedMs } : {}),
              ...(error.deadlineMs !== undefined ? { deadlineMs: error.deadlineMs } : {}),
            },
          );
          if (entry.mutating && entry.written) {
            if (error.reason === 'protocol_incompatible') unconfirmedReply('Codex daemon', 'malformed response', copy);
            else markDeliveryUnknown(copy);
          }
          entry.onFail?.(error);
          entry.reject(copy);
        }
        waiting.clear();
        if (!opened) {
          if (resolveAsOptional) resolveOpen({ [OPTIONAL_UNAVAILABLE]: true, error });
          else rejectOpen(error);
        }
      }

      function onAbort() {
        if (closed) return;
        fail(resolveStopped(signal) ?? stopError(signal));
      }

      function write(buffer) {
        child.stdin.write(buffer);
      }

      // Class (b): one request on an open connection. A written mutation is never repeated; reads are
      // repeated only by their caller's inquiry.
      async function request(method, params, { mutating = false, signal: requestSignal, timeoutMs: limit = 15000, allowNotFound = false } = {}) {
        const detailMethod = method === 'initialize' ? 'daemon_initialize'
          : method === 'thread/list' ? 'daemon_thread_list'
          : method === 'thread/read' ? 'daemon_thread_read'
          : method === 'turn/start' ? 'daemon_turn_start'
          : method === 'thread/queue/add' ? 'daemon_queue_add'
          : undefined;
        const targetRef = typeof params?.threadId === 'string' ? hashRef('target', params.threadId) : undefined;
        const result = await diagSpan({
          comp: 'codex',
          phase: 'daemon_rpc',
          transport: 'daemon',
          budget_ms: limit,
          ...(detailMethod ? { detail: detailMethod } : {}),
          ...(targetRef ? { target_ref: targetRef } : {}),
        }, async rpcSpan => {
          if (closed || stdoutEnded || child.stdin?.destroyed || child.stdin?.writableEnded) {
            const err = closeCause ?? (opened
              ? postOpenCloseError(child.exitCode ?? exitedCode ?? null, 'The Codex daemon connection is closed.')
              : Object.assign(new DaemonUnavailableError('The Codex daemon connection is closed.'), { reason: 'route_unavailable' }));
            const reason = err?.reason
              ?? (err?.code === 'DAEMON_TIMEOUT' ? 'route_unverified'
                : (!isCancelledError(err) && err?.code !== 'BRIDGE_DEADLINE' ? 'route_unavailable' : undefined));
            rpcSpan.annotate({
              wrote: false,
              ...(reason ? { reason } : {}),
              ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
              detail: 'daemon_connection_closed',
            });
            throw err;
          }
          const effectiveSignal = requestSignal ?? (!opened ? signal : undefined);
          const stoppedErr = resolveStopped(effectiveSignal, { rpcSpan, mutating, written: false });
          if (stoppedErr) throw stoppedErr;
          const id = nextId++;
          return new Promise((resolve, reject) => {
            const entry = {
              mutating,
              allowNotFound,
              written: false,
              resolve: undefined,
              reject: undefined,
              onFail(err) {
                const reason = (entry.mutating && entry.written)
                  ? 'delivery_unconfirmed'
                  : (err?.reason
                    ?? (err?.code === 'DAEMON_TIMEOUT' ? 'route_unverified'
                      : err instanceof DaemonUnavailableError ? 'route_unavailable'
                      : (!isCancelledError(err) && err?.code !== 'BRIDGE_DEADLINE' ? 'route_unavailable' : undefined)));
                rpcSpan.annotate({
                  wrote: entry.written,
                  ...(reason ? { reason } : {}),
                  ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
                  detail: (err?.code === 'DAEMON_TIMEOUT' || err?.code === 'BRIDGE_DEADLINE') ? 'daemon_rpc_timeout'
                    : err?.code === ABNORMAL_CLOSE ? 'daemon_abnormal_close'
                    : 'daemon_connection_closed',
                });
              },
              onNotFound(rpcError) {
                rpcSpan.annotate({
                  ok: true,
                  lvl: 'debug',
                  wrote: entry.written,
                  ...(Number.isInteger(rpcError?.code) ? { rpc_code: rpcError.code } : {}),
                  detail: 'daemon_thread_not_found',
                });
              },
              onRpcError(rpcError) {
                rpcSpan.annotate({
                  wrote: entry.written,
                  ...(Number.isInteger(rpcError?.code) ? { rpc_code: rpcError.code } : {}),
                  detail: 'daemon_rpc_error',
                });
              },
            };
            let timer = null;
            const reqSigRem = remainingMs(effectiveSignal);
            if (!(Number.isFinite(reqSigRem) && reqSigRem <= limit + 1e-3)) {
              timer = setTimeout(() => {
                timer = null;
                if (closed) return;
                if (effectiveSignal?.aborted || remainingMs(effectiveSignal) <= 0) {
                  const expiredErr = resolveStopped(effectiveSignal, { rpcSpan, mutating, written: entry.written });
                  if (expiredErr) { fail(expiredErr); return; }
                }
                rpcSpan.annotate({
                  wrote: entry.written,
                  err_code: 'DAEMON_TIMEOUT',
                  reason: mutating && entry.written ? 'delivery_unconfirmed' : 'route_unverified',
                  detail: 'daemon_rpc_timeout',
                });
                if (!opened && !closed) openSpan.annotate({ err_code: 'DAEMON_TIMEOUT', reason: 'route_unverified', detail: 'daemon_open_timeout' });
                fail(daemonTimeoutError());
              }, Math.ceil(Math.max(0, limit)));
            }
            const onRequestAbort = () => {
              if (closed) return;
              fail(resolveStopped(requestSignal, { rpcSpan, mutating, written: entry.written }) ?? stopError(requestSignal));
            };
            const done = () => {
              if (timer !== null) { clearTimeout(timer); timer = null; }
              requestSignal?.removeEventListener('abort', onRequestAbort);
            };
            entry.resolve = value => { done(); rpcSpan.annotate({ wrote: entry.written }); resolve(value); };
            entry.reject = error => { done(); rpcSpan.annotate({ wrote: entry.written }); reject(error); };
            requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
            waiting.set(id, entry);
            try {
              const frame = encodeText(JSON.stringify({ id, method, params }));
              if (mutating) beforeWrite(requestSignal);
              entry.written = true;
              write(frame);
            } catch (error) {
              waiting.delete(id);
              entry.reject(mutating && entry.written ? markDeliveryUnknown(error) : error);
            }
          });
        });
        return result === THREAD_NOT_FOUND ? null : result;
      }

      function notify(method, params) {
        if (closed || stdoutEnded || child.stdin?.destroyed || child.stdin?.writableEnded) return;
        write(encodeText(JSON.stringify({ method, params })));
      }

      function handle(text) {
        let message;
        try { message = JSON.parse(text); } catch {
          if (!opened && !closed) openSpan.annotate({ detail: 'daemon_invalid_response' });
          fail(failure('Codex daemon returned invalid JSON.', 'protocol_incompatible')); return;
        }
        // A peer request can reuse a pending ID but can never acknowledge it.
        if (!object(message) || (!Object.hasOwn(message, 'method') && !Object.hasOwn(message, 'id'))) {
          if (!opened && !closed) openSpan.annotate({ detail: 'daemon_invalid_response' });
          fail(failure('Codex daemon returned a malformed response.', 'protocol_incompatible')); return;
        }
        if (Object.hasOwn(message, 'method')) return;
        const entry = waiting.get(message.id);
        if (!entry) return;
        const kind = rpcReplyKind(message);
        if (!kind) {
          if (!opened && !closed) openSpan.annotate({ detail: 'daemon_invalid_response' });
          fail(failure('Codex daemon returned a malformed response.', 'protocol_incompatible'));
          return;
        }
        waiting.delete(message.id);
        if (kind === 'error') {
          if (entry.allowNotFound && isThreadNotFound(message.error.code, message.error.message)) {
            entry.onNotFound?.(message.error);
            entry.resolve(THREAD_NOT_FOUND);
          } else {
            entry.onRpcError?.(message.error);
            entry.reject(appServerError('Codex daemon', message.error));
          }
        } else {
          entry.resolve(message.result);
        }
      }

      function failPreOpenClose(code) {
        if (closed) return;
        const stderrBytes = Buffer.byteLength(stderr, 'utf8');
        const stderrClass = classifyStderr(stderr);
        const openDetail = ACCESS_DENIED_STDERR_RE.test(stderr) ? 'daemon_access_denied'
          : /SUN_LEN|socket path (?:is )?too long/i.test(stderr) ? 'daemon_socket_too_long'
          : (/failed to connect/i.test(stderr) && DAEMON_NOT_RUNNING_RE.test(stderr)) ? 'daemon_not_running'
          : 'daemon_unreachable';
        if (openDetail === 'daemon_not_running' && optional) {
          openSpan.annotate({
            ok: true,
            lvl: 'debug',
            ...(typeof code === 'number' && Number.isSafeInteger(code) ? { exit_code: code } : {}),
            stderr_bytes: stderrBytes,
            stderr_class: stderrClass,
            detail: openDetail,
          });
          fail(new DaemonUnavailableError(NOT_RUNNING_MESSAGE), { resolveAsOptional: true });
          return;
        }
        openSpan.annotate({
          ...(typeof code === 'number' && Number.isSafeInteger(code) ? { exit_code: code } : {}),
          stderr_bytes: stderrBytes,
          stderr_class: stderrClass,
          reason: openDetail === 'daemon_access_denied' ? 'access_denied' : 'route_unavailable',
          detail: openDetail,
        });
        if (openDetail === 'daemon_access_denied') { fail(denied()); return; }
        // Only a missing or refusing socket proves that no daemon listens; other causes need other repairs.
        // The diagnostic itself never leaves this process: it can name private paths.
        const detail = openDetail === 'daemon_socket_too_long'
          ? 'The Codex daemon socket path is too long. Choose a shorter CODEX_HOME.'
          : openDetail === 'daemon_not_running' ? NOT_RUNNING_MESSAGE
          : 'The Codex daemon is not reachable. Check its status in the intended Codex environment.';
        fail(new DaemonUnavailableError(detail));
      }

      function postOpenCloseError(code, unexpectedMessage) {
        if (ACCESS_DENIED_STDERR_RE.test(stderr)) return denied();
        return code === 0
          ? new DaemonUnavailableError('The Codex daemon proxy disconnected.')
          : failure(unexpectedMessage, 'route_unavailable', { code: ABNORMAL_CLOSE });
      }

      function failPostOpenClose(code) {
        if (closed) return;
        fail(postOpenCloseError(code, 'The Codex daemon connection closed unexpectedly.'));
      }

      function handleStdoutEnd() {
        if (closed) return;
        try { child.stdin.end(); } catch { /* closing */ }
        if (!endGraceTimer) {
          endGraceTimer = setTimeout(() => {
            endGraceTimer = null;
            const code = child.exitCode ?? exitedCode ?? null;
            if (!opened) {
              failPreOpenClose(code);
              return;
            }
            failPostOpenClose(code);
          }, 250);
          endGraceTimer.unref?.();
        }
      }

      async function afterUpgrade() {
        try {
          const result = await request(
            'initialize',
            { clientInfo: { name: 'multi-agent-bridge', title: 'Multi-Agent Bridge', version: runtimeVersion },
              capabilities: { experimentalApi: true } },
            { timeoutMs: Math.max(1, Math.ceil(openDeadline - monotonicNow())) },
          );
          if (typeof result.userAgent !== 'string' || !result.userAgent) {
            openSpan.annotate({ detail: 'daemon_invalid_response' });
            throw failure('Codex daemon returned an unsupported initialize result.', 'protocol_incompatible');
          }
          if (closed || stdoutEnded || child.stdin?.destroyed || child.stdin?.writableEnded) {
            handleStdoutEnd();
            return;
          }
          if (signal?.aborted || remainingMs(signal) <= 0) {
            const stoppedErr = resolveStopped(signal);
            if (stoppedErr) { fail(stoppedErr); return; }
          }
          notify('initialized', {});
          opened = true;
          if (connectTimer !== null) { clearTimeout(connectTimer); connectTimer = null; }
          resolveOpen({
            request,
            close() {
              if (closed) return;
              try { write(encodeClose()); } catch { /* the child is already gone */ }
              // One shutdown path: it settles every pending request with the right
              // delivery classification, clears timers and listeners, and stops the proxy.
              fail(new Error('The Codex daemon connection was closed.'));
            },
          });
        } catch (error) { fail(error); }
      }

      child.on('exit', code => {
        childExited = true;
        if (typeof code === 'number' && Number.isSafeInteger(code)) exitedCode = code;
        clearKillTimer();
        if (!closed) handleStdoutEnd();
      });
      child.on('error', error => {
        childExited = true;
        clearKillTimer();
        const err = launchError(error);
        if (!opened && !closed) {
          openSpan.annotate({
            ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
            reason: err.reason ?? 'route_unavailable',
            detail: 'daemon_spawn_error',
          });
        }
        fail(err);
      });
      child.stdin.on('error', () => {
        if (!closed && opened) handleStdoutEnd();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (closed) return;
        stderr = (stderr + chunk).slice(-4096);
      });
      const streamError = () => (opened
        ? failure('The Codex daemon connection failed.', 'route_unavailable', { code: ABNORMAL_CLOSE })
        : Object.assign(new DaemonUnavailableError('The Codex daemon connection failed.'), { reason: 'route_unavailable' }));
      child.stdout.on('error', () => {
        if (!opened && !closed) openSpan.annotate({ reason: 'route_unavailable', detail: 'daemon_unreachable' });
        fail(streamError());
      });
      child.stdout.on('end', () => {
        stdoutEnded = true;
        handleStdoutEnd();
      });
      child.stderr.on('error', () => {
        if (!opened && !closed) openSpan.annotate({ reason: 'route_unavailable', detail: 'daemon_unreachable' });
        fail(streamError());
      });
      child.on('close', code => {
        childExited = true;
        clearKillTimer();
        if (!opened) {
          failPreOpenClose(code);
          return;
        }
        failPostOpenClose(code);
      });
      child.stdout.on('data', chunk => {
        if (closed) return;
        let events;
        let invalid = null;
        // Frames decoded before an invalid one in the same chunk are still handled, so a response
        // that arrived intact is not downgraded to an uncertain outcome.
        try { events = decoder.push(chunk); } catch (error) { events = error.events ?? []; invalid = error; }
        for (const event of events) {
          if (closed) break;
          if (event.type === 'open') afterUpgrade();
          else if (event.type === 'text') handle(event.text);
          else if (event.type === 'ping') { try { write(encodePong(event.payload)); } catch { /* closing */ } }
          else if (event.type === 'close') {
            const closeErr = event.code === 1008 ? denied()
              : [undefined, 1000, 1001].includes(event.code) ? new DaemonUnavailableError('The Codex daemon closed the connection.')
              : failure('The Codex daemon connection closed without confirming a normal disconnect.', 'route_unavailable', [1011, 1012, 1013].includes(event.code) ? { code: ABNORMAL_CLOSE } : undefined);
            if (!opened && !closed) openSpan.annotate({ reason: closeErr.reason ?? 'route_unavailable', detail: 'daemon_ws_close' });
            fail(closeErr);
          }
        }
        if (invalid && !closed) {
          if (!opened) openSpan.annotate({ reason: invalid.reason ?? 'protocol_incompatible', detail: 'daemon_invalid_response' });
          fail(invalid);
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted || remainingMs(signal) <= 0) {
        const stoppedErr = resolveStopped(signal);
        if (stoppedErr) fail(stoppedErr);
      }
      if (!closed) {
        const openSigRem = remainingMs(signal);
        if (!(Number.isFinite(openSigRem) && openSigRem <= timeoutMs + 1e-3)) {
          connectTimer = setTimeout(() => {
            connectTimer = null;
            if (closed) return;
            if (signal?.aborted || remainingMs(signal) <= 0) {
              const stoppedErr = resolveStopped(signal);
              if (stoppedErr) { fail(stoppedErr); return; }
            }
            if (!opened && !closed) openSpan.annotate({ err_code: 'DAEMON_TIMEOUT', reason: 'route_unverified', detail: 'daemon_open_timeout' });
            fail(daemonTimeoutError());
          }, Math.ceil(Math.max(0, timeoutMs)));
        }
      }
      if (!closed) {
        try { write(Buffer.from(upgrade.text, 'latin1')); } catch (error) { fail(launchError(error)); }
      }
    });
  });
  if (opened?.[OPTIONAL_UNAVAILABLE]) throw opened.error;
  return opened;
}

const isThreadNotFound = (code, message) => code === -32600 && /^thread not found(?::|$)/i.test(message);

/** A validated app-server error, shared by the local proxy and SSH. Keep its structured data internal. */
export function appServerError(source, { code, message, data }) {
  if (/^(?:access (?:is )?denied|permission denied|unauthorized|forbidden)(?:[.: ]|$)/i.test(message)) return failure('The Codex app server denied this request. Check authorization before retrying.', 'access_denied', { rpcCode: code });
  const reason = isThreadNotFound(code, message) ? 'target_unavailable'
    : code === -32601 ? 'protocol_incompatible'
    : code === -32602 && /^invalid params(?::|$)/i.test(message) ? 'request_rejected' : 'internal_error';
  const detail = reason === 'target_unavailable' ? 'The selected thread was not found.' : reason === 'protocol_incompatible' ? 'The requested method is unsupported.' : reason === 'request_rejected' ? 'The request arguments were refused.' : 'The request failed. Check the application for its diagnostic.';
  return failure(`${source}: ${detail}`, reason,
    { rpcCode: code, rpcMessage: message, rpcData: data });
}

function appServerWriteError(source, error) {
  // Connection failures already carry their write classification.
  if (error.rpcCode === undefined) return error;
  // These replies prove the dispatcher or exact target refused before accepting input.
  return ['target_unavailable', 'protocol_incompatible', 'request_rejected', 'access_denied'].includes(error.reason)
    ? error : unconfirmedReply(source, undefined, error);
}

const CODEX_THREAD_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isCodexThreadUuid = threadId => typeof threadId === 'string' && threadId.length === 36 && CODEX_THREAD_UUID.test(threadId);

/** UUID casing is not part of identity; preserve non-UUID values for callers that validate separately. */
export function normalizeCodexThreadId(threadId) {
  return isCodexThreadUuid(threadId) ? threadId.toLowerCase() : threadId;
}

const THREAD_STATUSES = ['idle', 'active', 'notLoaded', 'systemError'];

const summarize = thread => {
  const rawTitle = typeof thread.name === 'string' && thread.name.trim()
    ? thread.name
    : (typeof thread.preview === 'string' ? thread.preview : '');
  return {
    thread_id: normalizeCodexThreadId(thread.id),
    title: sanitizeSingleLine(rawTitle, 200, ''),
    status: thread.status.type,
    cwd: sanitizeSingleLine(thread.cwd ?? '', 4096, '', { collapseSpaces: false }),
    host_id: 'local',
    // Discovery transport, not the current client: originator records creation only.
    source: 'terminal',
  };
};

export async function listTerminalThreads(connection, { limit = 30, signal, timeoutMs, budgetMs = 5000 } = {}) {
  const found = Object.assign([], { damaged: 0 });
  const seen = new Set();
  let cursor = null;
  const until = monotonicNow() + budgetMs;
  // Bounded: at most 40 pages of 50 stored threads, and no new page once the time budget is spent,
  // so discovery cannot stall every listing. An exact ID is still resolved by thread/read.
  // The originator is immutable creation metadata; a resumed thread may use any client.
  for (let page = 0; page < 40 && found.length < limit && (page === 0 || monotonicNow() < until); page++) {
    const result = await connection.request('thread/list', { limit: 50, sortKey: 'updated_at', ...(cursor ? { cursor } : {}) }, { signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    if (!Array.isArray(result.data) || (result.nextCursor != null && typeof result.nextCursor !== 'string')) {
      throw failure('Codex daemon returned an unsupported thread list.', 'protocol_incompatible');
    }
    // A damaged row is skipped and counted, so one bad entry neither hides the valid ones nor
    // lets the result pass for a complete catalog. A row whose status a send would refuse is
    // damaged too (E09); a thread in a system error cannot take a message.
    for (const thread of result.data) {
      if (typeof thread?.id !== 'string' || !thread.id.trim() || !THREAD_STATUSES.includes(thread.status?.type)) found.damaged++;
      else if (thread.status.type !== 'systemError') {
        const id = normalizeCodexThreadId(thread.id);
        if (seen.has(id)) continue;
        seen.add(id);
        found.push(summarize(thread));
      }
    }
    cursor = result.nextCursor ?? null;
    if (!cursor) break;
  }
  return Object.assign(found.slice(0, limit), { damaged: found.damaged });
}

export async function readTerminalThread(connection, threadId, { signal, timeoutMs } = {}) {
  threadId = normalizeCodexThreadId(threadId);
  try {
    const result = await connection.request(
      'thread/read',
      { threadId, includeTurns: false },
      { signal, allowNotFound: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    );
    if (result === null) return null;
    const thread = result?.thread;
    if (!object(thread)) throw failure('Codex daemon returned an unsupported thread read.', 'protocol_incompatible');
    if (normalizeCodexThreadId(thread.id) !== threadId) throw new Error('The Codex daemon returned a different thread than the selected task. Refresh the session list before sending.');
    if (!object(thread.status) || !THREAD_STATUSES.includes(thread.status.type)) {
      throw failure('Codex daemon returned an unsupported thread status.', 'protocol_incompatible');
    }
    return thread.id !== threadId ? { ...thread, id: threadId } : thread;
  } catch (error) {
    if (isThreadNotFound(error.rpcCode, error.rpcMessage)) return null;
    throw error;
  }
}

/** The thread is not attached to the daemon; nothing was written, so another route may be tried. */
export class TerminalNotLoadedError extends Error {
  constructor(message) { super(message); this.name = 'TerminalNotLoadedError'; }
}

export async function readTerminalPlan(connection, { threadId, signal, timeoutMs }) {
  threadId = normalizeCodexThreadId(threadId);
  const thread = await readTerminalThread(connection, threadId, { signal, timeoutMs }).catch(error => {
    if (error.code === ABNORMAL_CLOSE) error.lostBeforeAnswer = true;
    throw error;
  });
  if (!thread) throw failure('The selected Codex task was not found in the Codex daemon.', 'target_unavailable');
  const status = thread.status.type;
  if (status === 'notLoaded') {
    throw new TerminalNotLoadedError('The selected Codex session is not loaded in the daemon. Open it in a Codex terminal first.');
  }
  if (status === 'systemError') {
    throw failure('The selected Codex session reports a system error. Resolve it in the selected conversation before sending.', 'target_unavailable');
  }
  return { threadId };
}

/** Ordinary app-server input starts or joins a turn atomically, even when the thread changes state after the read. */
export async function submitAppServerInput(connection, { threadId, text, messageId = randomUUID(), signal }, source = 'Codex daemon') {
  const params = { threadId, input: [{ type: 'text', text }], clientUserMessageId: messageId };
  const options = { mutating: true, signal };
  try {
    const result = await connection.request('turn/start', params, options);
    const turnId = result?.turn?.id;
    if (typeof turnId !== 'string' || !turnId.trim()) throw unconfirmedReply(source, 'unsupported turn/start receipt');
    return { method: 'turn/start', turnId };
  } catch (error) {
    // Codex returns these errors only for NotSubmitted. No other internal error proves the input was refused.
    if (error.deliveryUnknown || error.rpcCode !== -32603 || error.rpcData != null ||
        !/^failed to submit turn input: ActiveTurnNotSteerable \{ turn_kind: (?:Review|Compact) \}$/.test(error.rpcMessage)) {
      throw appServerWriteError(source, error);
    }
  }
  let queued;
  try {
    queued = (await connection.request('thread/queue/add', params, options))?.queuedSubmission;
  } catch (error) {
    if (!error.deliveryUnknown && (error.rpcCode === -32601 || (error.rpcCode === -32600 &&
        (error.rpcMessage === 'user message queue is unavailable' || error.rpcMessage === `ephemeral thread does not support queued submissions: ${threadId}`)))) {
      throw failure('Codex refused input during this turn and its queue is unavailable. Retry once the turn finishes.', 'target_busy');
    }
    throw appServerWriteError(source, error);
  }
  if (typeof queued?.id !== 'string' || !queued.id.trim() || queued.clientUserMessageId !== messageId ||
      !Array.isArray(queued.input) || queued.input.length !== 1 || queued.input[0]?.type !== 'text' || queued.input[0].text !== text) {
    throw unconfirmedReply(source, 'unsupported thread/queue/add receipt');
  }
  return { method: 'thread/queue/add', queueId: queued.id };
}

export async function sendToTerminalThread(connection, options) {
  const plan = await readTerminalPlan(connection, options);
  return submitAppServerInput(connection, { ...options, ...plan });
}

// libuv doubles backslash runs and escapes every quote, so quote-heavy text can double in length;
// twice this limit plus the path and flags stays under the Windows 32767-character command line.
const QUEUE_TEXT_LIMIT = 16000;
const QUEUED = /Queued message (\S+) for thread (\S+?)\.?\s*$/m;

/** `codex queue --thread` also resolves titles; only an exact UUID is safe for bridge delivery. */
export function queueTargetRefusal(threadId) {
  return isCodexThreadUuid(threadId)
    ? null : 'The Codex queue route requires an exact session UUID; titles and aliases are not supported.';
}

/** Why the queue route cannot carry this text, or null. Only the queue route has these limits; the daemon route does not. */
export function queueRefusal(text, limit = QUEUE_TEXT_LIMIT) {
  // Windows command lines are limited to about 32 K characters.
  if (typeof text === 'string' && text.length > limit) {
    const excess = text.length - limit;
    return failure(`The message is too long for the Codex queue by ${excess} UTF-16 unit${excess === 1 ? '' : 's'}, including the bridge wrapper. Shorten the text by that amount or more.`, 'queued_message_too_long');
  }
  if (typeof text === 'string' && text.includes('\0')) return failure('The message contains a NUL character, which cannot be passed to the Codex queue route.', 'invalid_argument');
  return null;
}

/** Deliver through `codex queue`, for terminal sessions the daemon does not hold. Never retried.
 * Class (b): one queue run that may already have queued the message, so it is never repeated. */
export function queueToTerminalThread({ threadId, text, env = process.env, signal, timeoutMs = 30000, command, args } = {}) {
  try { throwIfStopped(signal); } catch (error) { return Promise.reject(error); }
  const target = queueTargetRefusal(threadId);
  const refusal = target ? failure(target, 'invalid_argument') : queueRefusal(text);
  if (refusal) return Promise.reject(refusal);
  threadId = normalizeCodexThreadId(threadId);
  const rawEnv = mergeChildEnv(process.env, env);
  const effective = scrubChildEnv(rawEnv);
  let executable;
  try { executable = resolveExecutable({ effective, rawEnv, command }); } catch (error) { return Promise.reject(error); }
  if (process.platform === 'win32') {
    // 2 * (text + path + ID) + 64 < 32767, even when libuv doubles the quoted arguments.
    const limit = 16351 - executable.length - threadId.length;
    if (limit < 1) return Promise.reject(failure('The executable path leaves no queue command-line budget. Select a shorter native Codex executable path.', 'invalid_argument'));
    const overBudget = queueRefusal(text, limit);
    if (overBudget) return Promise.reject(overBudget);
  }
  try { beforeWrite(signal); } catch (error) { return Promise.reject(error); }
  const unknown = detail => unconfirmedReply('Codex queue', detail);
  return diagSpan({
    comp: 'codex',
    phase: 'cli_exec',
    transport: 'queue',
    cli_kind: 'codex',
    target_ref: hashRef('target', threadId),
    budget_ms: timeoutMs,
  }, span => new Promise((resolve, reject) => {
    try {
      const child = execFile(executable, [...(args ?? []), 'queue', '--thread', threadId, '--message', text],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 65536, env: effective, signal }, (error, stdout, stderr) => {
          const stdoutStr = String(stdout ?? '');
          const stderrStr = String(stderr ?? '');
          const stdoutBytes = Buffer.byteLength(stdoutStr, 'utf8');
          const stderrBytes = Buffer.byteLength(stderrStr, 'utf8');
          const stderrClass = classifyStderr(stderrStr);
          if (error) {
            // Node sets `syscall: 'spawn <file>'` on errors raised while starting the child.
            const startFailure = typeof error.syscall === 'string' && error.syscall.startsWith('spawn');
            if (startFailure) {
              const err = launchError(error);
              span.annotate({
                wrote: false,
                reason: err.reason ?? 'route_unavailable',
                ...(typeof error.code === 'string' ? { err_code: error.code } : {}),
                stdout_bytes: stdoutBytes,
                stderr_bytes: stderrBytes,
                stderr_class: stderrClass,
                detail: 'cli_spawn_error',
              });
              reject(err);
              return;
            }
            if (error.code === 1 && /no rollout found for thread id|No active session found matching/i.test(stderrStr)) {
              span.annotate({
                wrote: false,
                exit_code: 1,
                killed: Boolean(error.killed),
                stdout_bytes: stdoutBytes,
                stderr_bytes: stderrBytes,
                stderr_class: stderrClass,
                detail: 'cli_pre_delivery_reject',
              });
              reject(failure('The selected Codex session was not found in the Codex thread store.', 'target_unavailable'));
              return;
            }
            const aborted = isCancelledError(error);
            const killed = Boolean(error.killed || error.signal || aborted);
            const detail = killed
              ? (signal?.aborted && signal.reason?.code !== 'BRIDGE_DEADLINE' ? 'cli_killed' : 'cli_timeout')
              : 'cli_nonzero_exit';
            span.annotate({
              wrote: true,
              reason: 'delivery_unconfirmed',
              ...(typeof error.code === 'number' && Number.isSafeInteger(error.code)
                ? { exit_code: error.code }
                : typeof error.code === 'string' ? { err_code: error.code } : {}),
              ...(typeof error.signal === 'string' ? { signal: error.signal } : {}),
              killed,
              stdout_bytes: stdoutBytes,
              stderr_bytes: stderrBytes,
              stderr_class: stderrClass,
              detail,
            });
            reject(unknown('queue command did not complete'));
            return;
          }
          const match = QUEUED.exec(stdoutStr);
          if (match && normalizeCodexThreadId(match[2]) === threadId) {
            span.annotate({
              wrote: true,
              exit_code: 0,
              killed: false,
              stdout_bytes: stdoutBytes,
              stderr_bytes: stderrBytes,
              stderr_class: stderrClass,
            });
            resolve({ method: 'queue', queueId: match[1] });
          } else {
            span.annotate({
              wrote: true,
              reason: 'delivery_unconfirmed',
              exit_code: 0,
              killed: false,
              stdout_bytes: stdoutBytes,
              stderr_bytes: stderrBytes,
              stderr_class: stderrClass,
              detail: 'cli_invalid_receipt',
            });
            reject(unknown('unexpected queue receipt'));
          }
        });
      child?.stdin?.on('error', () => {});
      child?.stdin?.end();
    } catch (spawnErr) {
      const err = launchError(spawnErr);
      span.annotate({
        wrote: false,
        reason: err.reason ?? 'route_unavailable',
        ...(typeof spawnErr?.code === 'string' ? { err_code: spawnErr.code } : {}),
        detail: 'cli_spawn_error',
      });
      reject(err);
    }
  }));
}

/** Read the CLI and daemon versions without starting anything (`codex app-server daemon version`).
 * Class (b): a diagnostic read whose failure is only a warning; doctor passes a smaller budget. */
export function readDaemonVersions({ env = process.env, command, args, signal, timeoutMs = 5000 } = {}) {
  if (signal?.aborted || remainingMs(signal) <= 0) return Promise.resolve(null);
  const rawEnv = mergeChildEnv(process.env, env);
  const effective = scrubChildEnv(rawEnv);
  let executable;
  try { executable = resolveExecutable({ effective, rawEnv, command }); } catch { return Promise.resolve(null); }
  return new Promise(resolve => {
    try {
      const child = execFile(executable, args ?? ['app-server', 'daemon', 'version'],
        { windowsHide: true, timeout: timeoutMs, env: effective, ...(signal ? { signal } : {}) }, (error, stdout) => {
          if (error) { resolve(null); return; }
          try {
            const parsed = JSON.parse(stdout);
            // A short version token only: never echo arbitrary command output.
            const version = value => typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(value) ? value : null;
            resolve({ cli: version(parsed.cliVersion), server: version(parsed.appServerVersion) });
          } catch { resolve(null); }
        });
      child?.stdin?.on('error', () => {});
      child?.stdin?.end();
    } catch { resolve(null); }
  });
}
