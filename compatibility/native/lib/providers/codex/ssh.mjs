// macOS uses Codex's public app-server on the Desktop-configured SSH host.
// This never opens the protected Desktop app-tools socket or starts a server.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { encodeClientFrame, FrameBuffer, MAX_FRAGMENTS, MAX_MESSAGE_BYTES as MAX_MESSAGE, readFrameLength, upgradeRequest } from './ws-jsonrpc.mjs';
import { appServerError, markDeliveryUnknown, normalizeCodexThreadId, rpcReplyKind,
  submitAppServerInput, unconfirmedReply } from './daemon.mjs';
import { beforeWrite, monotonicNow, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { sshChildEnv } from '../../child-env.mjs';
import { classifyStderr, diagSpan, hashRef } from '../../diagnostics.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';

const runtimeVersion = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

const MAX_HEADER = 65536;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateSshHostAlias(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    throw failure('SSH host alias must be a concrete SSH configuration alias without options or shell characters.', 'setup_incomplete');
  }
  return value;
}

function text(value, name, limit = 65536) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit) {
    throw failure(`${name} must be nonempty bounded text.`, 'invalid_argument');
  }
  return value;
}

function selectedThreadId(value) {
  const id = text(value, 'Selected Codex task ID', 512);
  if (/[\r\n\0]/.test(id)) throw failure('Selected Codex task ID contains invalid control characters.', 'invalid_argument');
  return normalizeCodexThreadId(id);
}

function loadedThreadId(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 512 || /[\r\n\0]/.test(value)) {
    throw failure('Unsupported Codex SSH loaded-thread catalog.', 'protocol_incompatible');
  }
  return normalizeCodexThreadId(value);
}

function clientFrame(payload, opcode = 1) {
  if (payload.length > MAX_MESSAGE) throw new Error('Codex SSH request exceeds the transport limit.');
  return encodeClientFrame(opcode, payload);
}

class SshRpc {
  // Class (b): one SSH session including its connection; a written turn is never repeated.
  constructor({ sshHostAlias, signal, spawnImpl = spawn, timeoutMs = 30000 }) {
    throwIfStopped(signal);
    const alias = validateSshHostAlias(sshHostAlias);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Invalid Codex SSH timeout.');
    this.deadline = monotonicNow() + timeoutMs;
    this.frames = new FrameBuffer();
    this.pending = Buffer.alloc(0); this.calls = new Map(); this.id = 0;
    this.fragments = []; this.fragmentBytes = 0; this.fragmenting = false;
    this.closed = false; this.upgraded = false; this.signal = signal;
    this.childExited = false; this.endGraceTimer = null; this.killTimer = null;
    this.openDetail = undefined; this.exitCode = undefined; this.stderrClass = undefined;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // Attach rejection handling immediately, including a synchronous spawn failure.
    this.ready.catch(() => {});
    const { text: upgrade, accept } = upgradeRequest('/rpc');
    this.accept = accept;
    this.abort = () => this.fail(stopError(signal));
    signal?.addEventListener('abort', this.abort, { once: true });
    const sigRem = remainingMs(signal);
    this.timer = (Number.isFinite(sigRem) && sigRem <= timeoutMs + 1e-3)
      ? null
      : setTimeout(() => {
        try {
          throwIfStopped(this.signal);
        } catch (error) {
          this.fail(error);
          return;
        }
        this.fail(this.timeoutError());
      }, Math.max(1, Math.ceil(this.deadline - monotonicNow())));
    try {
      this.child = spawnImpl('/usr/bin/ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
        '-oControlMaster=no', '-oControlPath=none', '-oConnectTimeout=5', '--', alias, 'exec "$SHELL" -lc \'exec codex app-server proxy\''],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshChildEnv(process.env) });
      if (!this.child.stdin || !this.child.stdout || !this.child.stderr) {
        this.openDetail = 'ssh_spawn_error';
        throw failure('SSH proxy streams are unavailable.', 'route_unavailable');
      }
      const clearKillTimer = () => {
        if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
      };
      this.child.on('error', () => {
        this.childExited = true;
        clearKillTimer();
        if (!this.upgraded) this.openDetail = 'ssh_spawn_error';
        this.fail(failure('Could not start the configured SSH proxy.', 'route_unavailable'));
      });
      let diagnostic = '';
      let exitedCode = null;
      this.child.stderr.setEncoding('utf8');
      this.child.stderr.on('data', chunk => {
        if (this.closed) return;
        diagnostic = (diagnostic + chunk).slice(-4096);
      });
      const failClose = code => {
        // Fixed operator actions only; never carry remote stderr into a result.
        if (typeof code === 'number' && Number.isSafeInteger(code)) this.exitCode = code;
        this.stderrClass = classifyStderr(diagnostic);
        const problem = !this.upgraded && /host key verification failed|remote host identification has changed/i.test(diagnostic)
          ? ['SSH host-key verification failed.', 'Verify the configured host key with its operator.', 'ssh_host_key']
          : !this.upgraded && code === 127 && /codex.*(?:not found|command not found)|command not found.*codex/i.test(diagnostic)
          ? ['The remote login shell could not find Codex.', 'Configure its login PATH to include Codex.', 'ssh_executable_missing']
          : !this.upgraded && /permission denied/i.test(diagnostic) ? ['SSH authentication was denied.', 'Check authorized noninteractive authentication for the selected alias.', 'ssh_auth_denied']
          : null;
        if (!this.upgraded && !this.openDetail) {
          this.openDetail = problem ? problem[2] : 'ssh_closed_early';
        }
        this.fail(problem ? failure(`${problem[0]} ${problem[1]}`, problem[2], { nextAction: problem[1] })
          : failure('The configured SSH proxy closed before replying. Check connectivity to the configured host.', 'route_unavailable'));
      };
      const scheduleEndGrace = () => {
        if (this.closed) return;
        try { this.child.stdin.end(); } catch { /* closing */ }
        if (!this.endGraceTimer) {
          this.endGraceTimer = setTimeout(() => {
            this.endGraceTimer = null;
            if (!this.closed) failClose(this.child?.exitCode ?? exitedCode ?? null);
          }, 250);
          this.endGraceTimer.unref?.();
        }
      };
      this.child.on('exit', code => {
        this.childExited = true;
        if (typeof code === 'number' && Number.isSafeInteger(code)) exitedCode = code;
        clearKillTimer();
        if (!this.closed) scheduleEndGrace();
      });
      this.child.on('close', code => {
        this.childExited = true;
        clearKillTimer();
        failClose(code);
      });
      this.child.stdin.on('error', () => {
        if (!this.closed && this.upgraded) scheduleEndGrace();
      });
      this.child.stdout.on('error', () => this.fail(failure('Could not read from the configured SSH proxy.', 'route_unavailable')));
      this.child.stderr.on('error', () => this.fail(failure('Could not read from the configured SSH proxy.', 'route_unavailable')));
      this.child.stdout.on('end', () => {
        if (this.closed) return;
        if (this.upgraded) {
          this.fail(failure('The configured SSH proxy closed before replying.', 'route_unavailable'));
          return;
        }
        scheduleEndGrace();
      });
      this.child.stdout.on('data', chunk => { try { this.receive(chunk); } catch (error) { this.fail(error); } });
      // Drain stderr without exposing login banners, diagnostics, or credentials.
      this.child.stderr.resume();
      this.checkDeadline();
      this.child.stdin.write(upgrade);
    } catch (error) {
      if (!this.upgraded && !this.openDetail && !error?.reason) this.openDetail = 'ssh_spawn_error';
      this.fail(error?.reason || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'BRIDGE_DEADLINE'
        ? error
        : failure(error?.message || 'Could not start the configured SSH proxy.', 'route_unavailable'));
    }
  }

  timeoutError() {
    if (!this.upgraded) this.openDetail = 'ssh_timeout';
    return failure('Codex SSH request timeout; the route could not be verified in time.', 'route_unverified');
  }

  checkDeadline() {
    throwIfStopped(this.signal);
    if (monotonicNow() >= this.deadline) throw this.timeoutError();
  }

  receive(chunk) {
    if (this.closed) return;
    if (this.pending.length + chunk.length > MAX_MESSAGE + MAX_HEADER) throw failure('Codex SSH response exceeds the transport limit.', 'protocol_incompatible');
    const previous = this.pending.length;
    this.pending = this.frames.append(this.pending, chunk);
    if (!this.upgraded) {
      const end = this.pending.indexOf('\r\n\r\n', Math.max(0, previous - 3));
      if (end < 0) { if (this.pending.length > MAX_HEADER) throw failure('Codex SSH handshake exceeds the transport limit.', 'protocol_incompatible'); return; }
      if (end > MAX_HEADER) throw failure('Codex SSH handshake exceeds the transport limit.', 'protocol_incompatible');
      const head = this.pending.subarray(0, end).toString('latin1');
      // A login-shell banner ends its lines with LF or CRLF before the proxy's status line (W08).
      if (!head.startsWith('HTTP/') && /\nHTTP\/1\.1 /.test(head)) {
        this.openDetail = 'ssh_banner_before_handshake';
        throw failure('The remote shell printed output before the proxy handshake. Configure silent noninteractive shell startup.', 'protocol_incompatible');
      }
      const lines = head.split('\r\n');
      if (/^HTTP\/1\.[01] (401|403)\b/.test(lines[0])) {
        this.openDetail = 'ssh_access_denied';
        throw failure('Access to the Codex SSH proxy was denied. Check authorization before retrying.', 'access_denied');
      }
      const headers = new Map();
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon < 1) { this.openDetail = 'ssh_handshake_error'; throw failure('Invalid Codex SSH WebSocket handshake.', 'protocol_incompatible'); }
        const key = line.slice(0, colon).toLowerCase();
        if (headers.has(key)) { this.openDetail = 'ssh_handshake_error'; throw failure('Duplicate Codex SSH handshake header.', 'protocol_incompatible'); }
        headers.set(key, line.slice(colon + 1).trim());
      }
      if (!/^HTTP\/1\.1 101(?: |$)/.test(lines[0]) || headers.get('sec-websocket-accept') !== this.accept ||
          headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
          !headers.get('connection')?.toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
          headers.has('sec-websocket-extensions') || headers.has('sec-websocket-protocol')) {
        this.openDetail = 'ssh_handshake_error';
        throw failure('Invalid Codex SSH WebSocket handshake.', 'protocol_incompatible');
      }
      this.pending = this.pending.subarray(end + 4); this.upgraded = true; this.resolveReady();
    }
    while (this.pending.length >= 2 && !this.closed) {
      const first = this.pending[0], second = this.pending[1], opcode = first & 15, fin = !!(first & 128);
      if ((first & 112) || (second & 128)) throw failure('Invalid Codex SSH WebSocket frame.', 'protocol_incompatible');
      const short = second & 127;
      // SSH rejects invalid frame headers immediately, without waiting for extended length or payload bytes.
      if (opcode >= 8) {
        if (!fin || short >= 126 || (opcode === 8 && short === 1)) throw failure('Invalid Codex SSH WebSocket frame length.', 'protocol_incompatible');
        if (opcode !== 8 && opcode !== 9 && opcode !== 10) throw failure('Unsupported Codex SSH WebSocket frame.', 'protocol_incompatible');
      } else {
        if (opcode === 1) {
          if (this.fragmenting) throw failure('Invalid Codex SSH fragmented message.', 'protocol_incompatible');
        } else if (opcode !== 0 || !this.fragmenting) {
          throw failure('Unsupported Codex SSH WebSocket frame.', 'protocol_incompatible');
        }
        if (this.fragments.length >= MAX_FRAGMENTS) {
          throw failure('Codex SSH fragmented response exceeds the maximum fragment count.', 'protocol_incompatible');
        }
      }
      let length;
      try {
        length = readFrameLength(this.pending, 'Codex SSH response exceeds the transport limit.');
      } catch (error) {
        throw failure(error.message, 'protocol_incompatible');
      }
      if (!length) return;
      const { length: size, offset: header } = length;
      if (opcode < 8 && this.fragmentBytes + size > MAX_MESSAGE) {
        throw failure('Codex SSH fragmented response exceeds the transport limit.', 'protocol_incompatible');
      }
      if (this.pending.length < header + size) return;
      const payload = this.pending.subarray(header, header + size);
      this.pending = this.pending.subarray(header + size);
      if (opcode === 8) {
        const closeCode = size >= 2 ? payload.readUInt16BE(0) : undefined;
        if (closeCode === 1008) {
          throw failure('Access to the Codex SSH proxy was denied. Check authorization before retrying.', 'access_denied');
        }
        throw failure('The configured SSH route closed before replying. Check connectivity to the configured host.', 'route_unavailable');
      }
      if (opcode === 9) {
        if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
          try { this.child.stdin.write(clientFrame(payload, 10)); } catch { /* closing */ }
        }
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 1) {
        this.fragments = []; this.fragmentBytes = 0; this.fragmenting = true;
      }
      this.fragmentBytes += size;
      if (!fin) this.fragments.push(Buffer.from(payload));
      if (fin) {
        let value;
        const bytes = this.fragments.length ? Buffer.concat([...this.fragments, payload], this.fragmentBytes) : payload;
        try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch { /* handled as a malformed response below */ }
        this.fragments = []; this.fragmentBytes = 0; this.fragmenting = false;
        if (!object(value)) throw failure('Invalid Codex SSH JSON-RPC response.', 'protocol_incompatible');
        // Each peer owns its request-ID namespace. A server request may have the
        // same ID as our pending call, but can never acknowledge that call.
        if (Object.hasOwn(value, 'method')) continue;
        const call = this.calls.get(value.id);
        if (!call) continue; // Notifications and unrelated responses are not approvals.
        // A late read cannot prove a route. Keep a confirmed receipt for a write already made.
        if (!call.mutating) this.checkDeadline();
        this.calls.delete(value.id);
        const kind = rpcReplyKind(value);
        const written = call.mutating && call.written;
        if (kind === 'error') {
          call.reject(appServerError('Codex SSH', value.error));
        } else if (kind === 'result') call.resolve(value.result);
        else call.reject(written ? unconfirmedReply('Codex SSH', 'malformed response')
          : failure('Invalid Codex SSH JSON-RPC response.', 'protocol_incompatible'));
      }
    }
  }

  request(method, params, { mutating = false } = {}) {
    const detailMethod = method === 'initialize' ? 'ssh_initialize'
      : method === 'thread/loaded/list' ? 'ssh_loaded_list'
      : method === 'thread/read' ? 'ssh_thread_read'
      : method === 'turn/start' ? 'ssh_turn_start'
      : method === 'thread/queue/add' ? 'ssh_queue_add'
      : 'ssh_rpc';
    const targetRef = typeof params?.threadId === 'string' ? hashRef('target', params.threadId) : undefined;
    return diagSpan({
      comp: 'codex',
      phase: 'ssh_rpc',
      transport: 'ssh',
      detail: detailMethod,
      ...(targetRef ? { target_ref: targetRef } : {}),
    }, span => {
      this.checkDeadline();
      if (this.closed || this.child?.stdin?.destroyed || this.child?.stdin?.writableEnded) {
        const err = this.closeCause ?? failure('The configured SSH route is closed. Check connectivity to the configured host.', 'route_unavailable');
        span.annotate({ wrote: false, reason: err?.reason ?? 'route_unavailable', detail: 'ssh_closed' });
        return Promise.reject(err);
      }
      const id = ++this.id;
      const bytes = clientFrame(Buffer.from(JSON.stringify({ id, method, params })));
      return new Promise((resolve, reject) => {
        const call = {
          resolve: value => {
            span.annotate({ wrote: call.written });
            resolve(value);
          },
          reject: error => {
            span.annotate({
              wrote: call.written,
              ...(typeof error?.rpcCode === 'number' ? { rpc_code: error.rpcCode, detail: 'ssh_rpc_error' } : {}),
            });
            reject(error);
          },
          mutating,
          written: false,
        };
        this.calls.set(id, call);
        try {
          if (mutating) beforeWrite(this.signal);
          this.checkDeadline(); // Encoding and masking the frame can exhaust the local budget.
          if (this.closed || this.child?.stdin?.destroyed || this.child?.stdin?.writableEnded) {
            throw this.closeCause ?? failure('The configured SSH route is closed. Check connectivity to the configured host.', 'route_unavailable');
          }
          call.written = true;
          this.child.stdin.write(bytes);
        }
        catch (error) {
          if (this.closed) {
            this.calls.delete(id);
            call.reject(call.mutating && call.written ? markDeliveryUnknown(error) : error);
          } else {
            this.fail(error);
          }
        }
      });
    });
  }

  notify(method) {
    if (this.closed || this.child?.stdin?.destroyed || this.child?.stdin?.writableEnded) {
      throw this.closeCause ?? failure('The configured SSH route is closed. Check connectivity to the configured host.', 'route_unavailable');
    }
    const bytes = clientFrame(Buffer.from(JSON.stringify({ method, params: {} })));
    this.checkDeadline();
    this.child.stdin.write(bytes);
  }

  fail(error) {
    if (this.closed) return;
    this.closeCause = error;
    this.rejectReady(error);
    for (const call of this.calls.values()) {
      const copy = Object.assign(new Error(error.message), {
        name: error.name,
        code: error.code,
        reason: error.reason,
        ...(error.phase !== undefined ? { phase: error.phase } : {}),
        ...(error.elapsedMs !== undefined ? { elapsedMs: error.elapsedMs } : {}),
        ...(error.deadlineMs !== undefined ? { deadlineMs: error.deadlineMs } : {}),
      });
      if (call.mutating && call.written) {
        if (error.reason === 'protocol_incompatible') unconfirmedReply('Codex SSH', 'malformed response', copy);
        else markDeliveryUnknown(copy);
      }
      call.reject(copy);
    }
    this.calls.clear(); this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.endGraceTimer) { clearTimeout(this.endGraceTimer); this.endGraceTimer = null; }
    this.signal?.removeEventListener('abort', this.abort);
    this.pending = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmenting = false;
    this.frames.reset();
    try { this.child?.stdin?.destroy(); } catch { /* closing */ }
    try { this.child?.stdout?.destroy(); } catch { /* closing */ }
    try { this.child?.stderr?.destroy(); } catch { /* closing */ }
    try { this.child?.kill('SIGTERM'); } catch { /* already exited */ }
    this.child?.unref?.();
    if (this.child && !this.childExited && this.child.exitCode == null && this.child.signalCode == null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (!this.childExited && this.child.exitCode == null && this.child.signalCode == null) {
          try { this.child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, 1500);
      this.killTimer.unref?.();
    }
  }
}

async function connected(options) {
  return diagSpan({
    comp: 'codex',
    phase: 'ssh_open',
    transport: 'ssh',
    cli_kind: 'ssh',
    ...(Number.isInteger(options?.timeoutMs) ? { budget_ms: options.timeoutMs } : {}),
  }, async span => {
    const rpc = new SshRpc(options);
    try {
      await rpc.ready;
      const result = await rpc.request('initialize', { clientInfo: { name: 'multi-agent-bridge',
        title: 'Multi-Agent Bridge', version: runtimeVersion }, capabilities: { experimentalApi: true } });
      if (typeof result.userAgent !== 'string' || !result.userAgent) {
        span.annotate({ detail: 'ssh_invalid_initialize' });
        throw failure('Codex SSH returned an unsupported initialize result.', 'protocol_incompatible');
      }
      rpc.notify('initialized');
      return rpc;
    } catch (error) {
      const detail = rpc.openDetail
        ?? (error?.reason === 'ssh_host_key' ? 'ssh_host_key'
          : error?.reason === 'ssh_executable_missing' ? 'ssh_executable_missing'
          : error?.reason === 'ssh_auth_denied' ? 'ssh_auth_denied'
          : error?.reason === 'access_denied' ? 'ssh_access_denied'
          : error?.reason === 'route_unverified' ? 'ssh_timeout'
          : error?.reason === 'protocol_incompatible' ? 'ssh_handshake_error'
          : 'ssh_connect_error');
      span.annotate({
        detail,
        ...(typeof rpc.exitCode === 'number' ? { exit_code: rpc.exitCode } : {}),
        ...(rpc.stderrClass ? { stderr_class: rpc.stderrClass } : {}),
      });
      rpc.close();
      throw error;
    }
  });
}

function target(result, threadId) {
  if (!object(result?.thread) || normalizeCodexThreadId(result.thread.id) !== threadId ||
      !object(result.thread.status) || !['idle', 'active', 'notLoaded', 'systemError'].includes(result.thread.status.type)) {
    throw failure('Codex SSH returned an unsupported target thread.', 'protocol_incompatible');
  }
  return result.thread;
}

function summary(thread, threadId, sshHostAlias) {
  if ((thread.name != null && typeof thread.name !== 'string') ||
      (thread.preview != null && typeof thread.preview !== 'string') ||
      (thread.cwd != null && (typeof thread.cwd !== 'string' || Buffer.byteLength(thread.cwd) > 4096 || thread.cwd.includes('\0')))) {
    throw failure('Codex SSH returned unsupported thread metadata.', 'protocol_incompatible');
  }
  const title = [thread.name, thread.preview, threadId]
    .find(value => typeof value === 'string' && value.trim());
  return { thread_id: threadId, title: sanitizeSingleLine(title, 200, threadId),
    status: thread.status.type, cwd: sanitizeSingleLine(thread.cwd ?? '', 4096, '', { collapseSpaces: false }), host_id: `ssh:${sshHostAlias}` };
}

export async function listSshCodexChats(options = {}) {
  const limit = options.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('limit must be between 1 and 50');
  const rpc = await connected(options);
  try {
    const loaded = await rpc.request('thread/loaded/list', {});
    if (!Array.isArray(loaded.data)) throw failure('Unsupported Codex SSH loaded-thread catalog.', 'protocol_incompatible');
    const ids = [...new Set(loaded.data.map(loadedThreadId))];
    const chats = [];
    for (const id of ids.slice(0, 200)) {
      if (chats.length >= limit) break;
      let read;
      try {
        read = await rpc.request('thread/read', { threadId: id, includeTurns: false });
      } catch (error) {
        if (error?.reason === 'target_unavailable') continue;
        throw error;
      }
      const thread = target(read, id);
      if (thread.status.type !== 'idle' && thread.status.type !== 'active') continue;
      chats.push(summary(thread, id, options.sshHostAlias));
    }
    return chats;
  } finally { rpc.close(); }
}

export async function sendSshCodex(options = {}) {
  const threadId = selectedThreadId(options.threadId);
  // The service/store already bounds user text to 64 KiB. The transport also
  // carries its verified sender notice, so enforce the frame bound here.
  const message = text(options.message, 'Message', MAX_MESSAGE);
  validateSshHostAlias(options.sshHostAlias);
  beforeWrite(options.signal);
  const rpc = await connected(options);
  try {
    const read = await rpc.request('thread/read', { threadId, includeTurns: false });
    const status = target(read, threadId).status.type;
    if (status === 'systemError') throw failure('The selected SSH chat reports a system error. Resolve the error in that chat before sending.', 'target_unavailable');
    if (status === 'notLoaded') throw failure('The selected SSH chat is not loaded. Open it on the configured host before sending.', 'target_unavailable');
    // Input to an already-loaded thread needs no subscription. Resuming here
    // could load a conversation closed after the read and hydrate its history.
    const sent = await submitAppServerInput(rpc, { threadId, text: message, messageId: options.messageId, signal: options.signal }, 'Codex SSH');
    return { transport: 'ssh-app-server', ...(sent.queueId ? { queueId: sent.queueId } : { turnId: sent.turnId }), threadId };
  } finally { rpc.close(); }
}
