// Codex Desktop's bundled app-tools pipe is a local, version-sensitive interface.
// This adapter intentionally does not start a separate Codex agent or CLI session.
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { listSshCodexChats, sendSshCodex } from './ssh.mjs';
import { beforeWrite, monotonicNow, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { diagSpan, hashRef } from '../../diagnostics.mjs';
import { markDeliveryUnknown, normalizeCodexThreadId, rpcReplyKind, unconfirmedReply } from './daemon.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';

const maxFrameBytes = 8 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 4_000;
export const MAX_CODEX_CHAT_LIMIT = 50;

const formatSec = ms => (Math.max(0, ms) / 1000).toFixed(1);

function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required.`);
  return value;
}

function encodeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length > maxFrameBytes) throw new Error('Codex Desktop request exceeds 8 MiB.');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function preConnectTimeoutError(rpcMethod, elapsedMs = 0) {
  return Object.assign(
    new Error('Codex Desktop did not accept the connection before the local request timeout.'),
    {
      code: 'DESKTOP_TIMEOUT',
      reason: 'route_unverified',
      wrote: false,
      phase: 'connect',
      ...(rpcMethod ? { rpcMethod } : {}),
      elapsedMs,
    },
  );
}

function throwIfDesktopStopped(signal, rpcMethod) {
  try {
    throwIfStopped(signal);
  } catch (error) {
    if (error?.code === 'ATTEMPT_TIMEOUT') throw preConnectTimeoutError(rpcMethod, 0);
    throw error;
  }
}

// Class (b): one framed request to the local Desktop pipe. A submitted call is reported unconfirmed and
// never repeated; discovery passes the sub-budgets in DESKTOP_TIMEOUTS instead.
function request(pipePath, method, params, { timeoutMs = 30000, connectTimeoutMs, mutating = false, signal } = {}) {
  const rpcMethod = method === 'tools/call' && typeof params?.tool === 'string' && params.tool
    ? params.tool
    : method;
  throwIfDesktopStopped(signal, rpcMethod);
  requiredText(pipePath, 'Codex Desktop pipe path');
  if (!Number.isFinite(timeoutMs)) {
    throw new RangeError('Codex Desktop request timeout must be a finite number.');
  }
  if (timeoutMs <= 0) {
    throw preConnectTimeoutError(rpcMethod, 0);
  }
  if (mutating) beforeWrite(signal);
  const id = 1;
  const frame = encodeFrame({ id, jsonrpc: '2.0', method, params });
  const detailMethod = method === 'tools/list' ? 'desktop_tools_list'
    : method === 'tools/call'
      ? (params?.tool === 'list_threads' ? 'desktop_list_threads'
        : params?.tool === 'send_message_to_thread' ? 'desktop_send_message'
        : 'desktop_tools_call')
      : undefined;
  const targetRef = params?.tool === 'send_message_to_thread' && typeof params?.arguments?.threadId === 'string'
    ? hashRef('target', params.arguments.threadId)
    : undefined;
  const effectiveConnectTimeoutMs = Math.max(
    1,
    Math.min(
      timeoutMs,
      Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
        ? connectTimeoutMs
        : Math.min(DEFAULT_CONNECT_TIMEOUT_MS, timeoutMs),
    ),
  );
  return diagSpan({
    comp: 'codex',
    phase: 'pipe_rpc',
    transport: 'desktop',
    budget_ms: timeoutMs,
    ...(detailMethod ? { detail: detailMethod } : {}),
    ...(targetRef ? { target_ref: targetRef } : {}),
  }, span => new Promise((resolve, reject) => {
    const startedAt = monotonicNow();
    const elapsed = () => Math.max(0, Math.round(monotonicNow() - startedAt));
    const socket = net.createConnection(pipePath);
    // O(N) chunk accumulator with head cursor: concatenate only when a complete length-prefixed frame is buffered.
    const chunks = [];
    let head = 0;
    let bufferedBytes = 0;
    let offset = 0;
    let finished = false;
    let submitted = false;
    let connectTimer = null;
    let replyTimer = null;

    function compactChunks() {
      if (head === chunks.length) {
        chunks.length = 0;
        head = 0;
      } else if (head >= 64 && head * 2 >= chunks.length) {
        chunks.splice(0, head);
        head = 0;
      }
    }

    function readHeaderLength() {
      const first = chunks[head];
      if (first.length - offset >= 4) return first.readUInt32LE(offset);
      const header = Buffer.allocUnsafe(4);
      let copied = 0;
      let idx = head;
      let pos = offset;
      while (copied < 4) {
        const buf = chunks[idx];
        const take = Math.min(4 - copied, buf.length - pos);
        buf.copy(header, copied, pos, pos + take);
        copied += take;
        idx++;
        pos = 0;
      }
      return header.readUInt32LE(0);
    }

    function consumeBytes(count) {
      bufferedBytes -= count;
      const first = chunks[head];
      const firstAvail = first.length - offset;
      if (count < firstAvail) {
        const slice = first.subarray(offset, offset + count);
        offset += count;
        return slice;
      }
      if (count === firstAvail) {
        const slice = offset === 0 ? first : first.subarray(offset);
        chunks[head++] = undefined;
        offset = 0;
        compactChunks();
        return slice;
      }
      const out = Buffer.allocUnsafe(count);
      let written = 0;
      while (written < count) {
        const buf = chunks[head];
        const avail = buf.length - offset;
        const take = Math.min(count - written, avail);
        buf.copy(out, written, offset, offset + take);
        written += take;
        if (take === avail) {
          chunks[head++] = undefined;
          offset = 0;
        } else {
          offset += take;
        }
      }
      compactChunks();
      return out;
    }

    const timeoutError = () => {
      const elapsedMs = elapsed();
      const meta = {
        code: 'DESKTOP_TIMEOUT',
        wrote: submitted,
        phase: submitted ? 'reply' : 'connect',
        rpcMethod,
        elapsedMs,
      };
      if (mutating && submitted) {
        return Object.assign(
          unconfirmedReply('Codex Desktop', `${rpcMethod} reply timed out after ${formatSec(elapsedMs)} s`),
          meta,
        );
      }
      return Object.assign(new Error(submitted
        ? 'Codex Desktop did not answer before the local request timeout.'
        : 'Codex Desktop did not accept the connection before the local request timeout.'), { reason: 'route_unverified', ...meta });
    };

    function failTimeout() {
      if (finished) return;
      span.annotate({
        wrote: submitted,
        err_code: 'DESKTOP_TIMEOUT',
        reason: mutating && submitted ? 'delivery_unconfirmed' : 'route_unverified',
        detail: submitted ? 'desktop_reply_timeout' : 'desktop_connect_timeout',
      });
      fail(timeoutError());
    }

    const onTimeout = () => {
      if (finished) return;
      if (checkStopped()) return;
      failTimeout();
    };

    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimer);
      clearTimeout(replyTimer);
      connectTimer = null;
      replyTimer = null;
      chunks.length = 0;
      head = 0;
      bufferedBytes = 0;
      offset = 0;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      span.annotate({ wrote: submitted });
      if (error) reject(error);
      else resolve(result);
    }

    function fail(error) {
      // An output backpressure signal can be shared by multiple requests. Uncertainty belongs to this write alone.
      if (error === signal?.reason) error = Object.assign(new Error(error.message), error);
      finish(mutating && submitted && !error?.deliveryUnknown ? markDeliveryUnknown(error) : error);
    }

    function malformedReply(detail) {
      const elapsedMs = elapsed();
      span.annotate({
        wrote: submitted,
        reason: mutating && submitted ? 'delivery_unconfirmed' : 'protocol_incompatible',
        detail: 'desktop_malformed_reply',
      });
      const extra = { wrote: submitted, rpcMethod, elapsedMs };
      finish(mutating && submitted
        ? Object.assign(unconfirmedReply('Codex Desktop', `${rpcMethod} returned ${detail}`), extra)
        : failure(`Codex Desktop returned ${detail}.`, 'protocol_incompatible', extra));
    }

    function onAbort() {
      if (finished) return;
      const reasonCode = signal?.reason?.code;
      if (reasonCode === 'ATTEMPT_TIMEOUT') {
        failTimeout();
        return;
      }
      if (reasonCode === 'BRIDGE_DEADLINE') {
        span.annotate({
          wrote: submitted,
          err_code: 'BRIDGE_DEADLINE',
          reason: mutating && submitted ? 'delivery_unconfirmed' : 'deadline',
          detail: submitted ? 'desktop_reply_timeout' : 'desktop_connect_timeout',
        });
        fail(stopError(signal));
        return;
      }
      fail(stopError(signal));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    function checkStopped() {
      if (signal?.aborted) { onAbort(); return true; }
      try {
        throwIfStopped(signal);
        return false;
      } catch (error) {
        if (error?.code === 'ATTEMPT_TIMEOUT') {
          failTimeout();
          return true;
        }
        if (error?.code === 'BRIDGE_DEADLINE') {
          span.annotate({
            wrote: submitted,
            err_code: 'BRIDGE_DEADLINE',
            reason: mutating && submitted ? 'delivery_unconfirmed' : 'deadline',
            detail: submitted ? 'desktop_reply_timeout' : 'desktop_connect_timeout',
          });
        }
        fail(error);
        return true;
      }
    }

    if (!finished) {
      const signalRem = remainingMs(signal);
      const connectDelayMs = Math.max(1, Math.ceil(effectiveConnectTimeoutMs));
      if (!(Number.isFinite(signalRem) && signalRem <= effectiveConnectTimeoutMs + 1e-3)) {
        connectTimer = setTimeout(onTimeout, connectDelayMs);
      }
    }

    socket.on('connect', () => {
      clearTimeout(connectTimer);
      connectTimer = null;
      if (finished) return;
      if (checkStopped()) return;
      const elapsedExact = Math.max(0, monotonicNow() - startedAt);
      const rem = timeoutMs - elapsedExact;
      if (rem <= 0 || elapsedExact >= effectiveConnectTimeoutMs) {
        if (checkStopped()) return;
        failTimeout();
        return;
      }
      if (mutating) {
        try { beforeWrite(signal); } catch (error) { fail(error); return; }
      }
      submitted = true;
      try {
        socket.write(frame);
      } catch (error) {
        const writeElapsedMs = elapsed();
        const errCode = typeof error?.code === 'string' ? error.code : undefined;
        span.annotate({
          wrote: submitted,
          ...(errCode ? { err_code: errCode } : {}),
          reason: mutating && submitted ? 'delivery_unconfirmed' : 'route_unavailable',
          detail: 'desktop_write_error',
        });
        const extra = { wrote: submitted, rpcMethod, elapsedMs: writeElapsedMs, ...(errCode ? { errCode } : {}) };
        if (mutating && submitted) {
          finish(Object.assign(unconfirmedReply('Codex Desktop', `write failed for ${rpcMethod}`), extra));
        } else {
          const code = errCode ? ` (${errCode})` : '';
          fail(failure(`Could not communicate with Codex Desktop${code}.`, 'route_unavailable', extra));
        }
        return;
      }
      if (finished) return;
      const replyRem = Math.max(0, timeoutMs - Math.max(0, monotonicNow() - startedAt));
      const signalRem = remainingMs(signal);
      if (!(Number.isFinite(signalRem) && signalRem <= replyRem + 1e-3)) {
        replyTimer = setTimeout(onTimeout, Math.max(1, Math.ceil(replyRem)));
      }
    });
    socket.on('error', error => {
      if (finished) return;
      const elapsedMs = elapsed();
      const errCode = typeof error?.code === 'string' ? error.code : undefined;
      const extra = { wrote: submitted, rpcMethod, elapsedMs, ...(errCode ? { errCode } : {}) };
      if (['EACCES', 'EPERM'].includes(error.code)) {
        span.annotate({ wrote: submitted, err_code: error.code, reason: 'access_denied', detail: 'desktop_access_denied' });
        fail(failure('Access to the selected Codex Desktop endpoint was denied. Check authorization before retrying.', 'access_denied', extra));
        return;
      }
      if (error.code === 'ENOENT') {
        span.annotate({ wrote: submitted, err_code: 'ENDPOINT_GONE', reason: mutating && submitted ? 'delivery_unconfirmed' : 'route_unavailable', detail: 'desktop_endpoint_gone' });
        fail(Object.assign(new Error('This Codex Desktop endpoint belongs to an earlier Codex Desktop launch and no longer exists.'),
          { code: 'ENDPOINT_GONE', ...(mutating && submitted ? {} : { reason: 'route_unavailable' }), ...extra }));
        return;
      }
      span.annotate({
        wrote: submitted,
        ...(errCode ? { err_code: errCode } : {}),
        reason: mutating && submitted ? 'delivery_unconfirmed' : 'route_unavailable',
        detail: 'desktop_socket_error',
      });
      if (mutating && submitted) {
        finish(Object.assign(unconfirmedReply('Codex Desktop', `socket error after writing ${rpcMethod}${errCode ? ` (${errCode})` : ''}`), extra));
        return;
      }
      const code = errCode ? ` (${errCode})` : '';
      fail(failure(`Could not communicate with Codex Desktop${code}.`, 'route_unavailable', extra));
    });
    socket.on('close', () => {
      if (!finished) {
        const elapsedMs = elapsed();
        span.annotate({
          wrote: submitted,
          reason: mutating && submitted ? 'delivery_unconfirmed' : 'route_unavailable',
          detail: 'desktop_closed_early',
        });
        const extra = { wrote: submitted, rpcMethod, elapsedMs };
        if (mutating && submitted) {
          finish(Object.assign(unconfirmedReply('Codex Desktop', `socket closed after writing ${rpcMethod}`), extra));
        } else {
          fail(failure('Codex Desktop closed its local connection before replying.', 'route_unavailable', extra));
        }
      }
    });
    socket.on('data', chunk => {
      if (finished || !chunk || chunk.length === 0) return;
      // Timers can run after socket callbacks on a busy event loop. Keep confirmed write receipts.
      if (!mutating) {
        if (checkStopped()) return;
        if (monotonicNow() - startedAt >= timeoutMs) { onTimeout(); return; }
      }
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      while (!finished && bufferedBytes >= 4) {
        const length = readHeaderLength();
        if (length === 0 || length > maxFrameBytes) {
          malformedReply('an invalid frame length');
          return;
        }
        if (bufferedBytes < length + 4) return;
        consumeBytes(4);
        const payload = consumeBytes(length);
        let response;
        try {
          response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
        } catch {
          malformedReply('an invalid JSON response');
          return;
        }
        if (!response || typeof response !== 'object' || Array.isArray(response)) {
          malformedReply('an invalid response');
          return;
        }
        // A server request can reuse our numeric ID without answering this call.
        if (Object.hasOwn(response, 'method') || response.id !== id) continue;
        const kind = rpcReplyKind(response, true);
        if (kind === 'error') {
          const { code, message } = response.error;
          const elapsedMs = elapsed();
          const reason = code === -32602 && message === 'Invalid app tool request' ? 'request_rejected'
            : code === -32601 ? 'protocol_incompatible' : 'internal_error';
          span.annotate({
            wrote: submitted,
            rpc_code: code,
            reason: mutating && submitted && reason === 'internal_error' ? 'delivery_unconfirmed' : reason,
            detail: code === -32000 ? 'desktop_rpc_handler_stalled' : 'desktop_rpc_error',
          });
          const errFields = { code, rpcCode: code, rpcMethod, wrote: submitted, elapsedMs };
          if (mutating && submitted && reason === 'internal_error') {
            const detail = code === -32000
              ? `${rpcMethod} returned RPC error -32000 after ${formatSec(elapsedMs)} s`
              : `${rpcMethod} returned RPC error ${code}`;
            finish(Object.assign(unconfirmedReply('Codex Desktop', detail), errFields));
          } else {
            const text = reason === 'request_rejected'
              ? 'Codex Desktop rejected the app tool request. Check its arguments.'
              : reason === 'protocol_incompatible'
                ? 'Codex Desktop does not support this method. Check the app-tools configuration.'
                : code === -32000
                  ? `Codex Desktop could not complete the app tool request. Run bridge_doctor from an open Desktop task. (Codex Desktop app-tools handler returned RPC error -32000 on ${rpcMethod} after ${formatSec(elapsedMs)} s.)`
                  : 'Codex Desktop could not complete the app tool request. Run bridge_doctor from an open Desktop task.';
            finish(failure(text, reason, errFields));
          }
        } else if (kind === 'result') {
          finish(null, response.result);
        } else {
          malformedReply('a malformed response');
        }
      }
    });
  }));
}

export async function listCodexTools(pipePath, { signal, timeoutMs = 10000, connectTimeoutMs } = {}) {
  const result = await request(pipePath, 'tools/list', { threadStartKind: 'all' }, { timeoutMs, connectTimeoutMs, signal });
  if (!Array.isArray(result.tools) || result.tools.some(tool => typeof tool?.name !== 'string')) {
    throw failure('Codex Desktop returned no usable app-tools catalog.', 'protocol_incompatible', { rpcMethod: 'tools/list', wrote: true });
  }
  return result.tools;
}

function appToolResult(result) {
  if (typeof result.success !== 'boolean' || !Array.isArray(result.contentItems)) return false;
  return result.contentItems.every(item => {
    switch (item?.type) {
      case 'inputText': return typeof item.text === 'string';
      case 'inputImage': return typeof item.imageUrl === 'string';
      case 'inputAudio': return typeof item.audioUrl === 'string';
      default: return false;
    }
  });
}

/** Discover actual local Codex chats through the running Desktop app. */
async function listNativeCodexChats({ pipePath, contextThreadId, limit = 30, pinnedIds, signal, timeoutMs = 10000, connectTimeoutMs, catalog }) {
  throwIfDesktopStopped(signal, 'list_threads');
  requiredText(contextThreadId, 'Registered Codex context task id');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CODEX_CHAT_LIMIT) {
    throw new Error(`limit must be between 1 and ${MAX_CODEX_CHAT_LIMIT}`);
  }
  const startedAt = monotonicNow();
  const resolvedCatalog = catalog ?? await listCodexTools(pipePath, { signal, timeoutMs, connectTimeoutMs });
  const tool = resolvedCatalog.find(item => item?.name === 'list_threads');
  if (typeof tool?.namespace !== 'string' || !tool.namespace) {
    throw failure('This Codex Desktop version does not expose chat discovery', 'protocol_incompatible', { rpcMethod: 'list_threads' });
  }
  let callTimeoutMs = timeoutMs;
  if (!catalog) {
    throwIfDesktopStopped(signal, 'list_threads');
    const elapsedExact = Math.max(0, monotonicNow() - startedAt);
    const rem = timeoutMs - elapsedExact;
    if (rem <= 0) {
      throw Object.assign(new Error('Codex Desktop did not answer before the local request timeout.'), {
        code: 'DESKTOP_TIMEOUT',
        reason: 'route_unverified',
        wrote: false,
        phase: 'connect',
        rpcMethod: 'list_threads',
        elapsedMs: Math.round(elapsedExact),
      });
    }
    callTimeoutMs = rem;
  }
  const result = await request(pipePath, 'tools/call', {
    arguments: { limit }, callerSource: 'codex', namespace: tool.namespace, tool: tool.name,
    threadId: contextThreadId, callId: `bridge-list-${randomUUID()}`, turnId: `bridge-list-${randomUUID()}`,
  }, { timeoutMs: callTimeoutMs, connectTimeoutMs, signal });
  if (!appToolResult(result)) {
    throw failure('Codex Desktop returned an unsupported chat discovery result', 'protocol_incompatible', {
      rpcMethod: 'list_threads',
      wrote: true,
      elapsedMs: Math.max(0, Math.round(monotonicNow() - startedAt)),
    });
  }
  if (!result.success) {
    throw failure('Codex Desktop did not complete its chat listing. Check the application and retry discovery.', 'desktop_listing_failed', {
      rpcMethod: 'list_threads',
      wrote: true,
      elapsedMs: Math.max(0, Math.round(monotonicNow() - startedAt)),
    });
  }
  let listing;
  for (const item of result.contentItems) {
    if (item.type !== 'inputText' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text);
      if (Array.isArray(parsed.threads)) { listing = parsed; break; }
    } catch { /* Other text items are not the structured listing. */ }
  }
  if (!listing || (listing.pinnedThreads != null && !Array.isArray(listing.pinnedThreads))) {
    throw failure('Codex Desktop returned an unsupported chat listing.', 'protocol_incompatible', { rpcMethod: 'list_threads', wrote: true });
  }
  const seen = new Set(), rows = [];
  for (const [items, cap] of [[listing.pinnedThreads ?? [], MAX_CODEX_CHAT_LIMIT], [listing.threads, limit]]) {
    let count = 0;
    for (const item of items) {
      const id = normalizeCodexThreadId(item?.id || item?.threadId);
      if (item?.kind !== 'codex' || (item.hostId != null && item.hostId !== 'local')) continue;
      if (typeof id !== 'string' || !id.trim()) throw failure('Codex Desktop returned a chat without a usable ID.', 'protocol_incompatible', { rpcMethod: 'list_threads', wrote: true });
      if (seen.has(id)) continue;
      seen.add(id);
      if (items === listing.pinnedThreads) pinnedIds?.add(id);
      rows.push({ thread_id: id, title: sanitizeSingleLine(item.title, 512, ''),
        status: typeof item.status === 'string' ? item.status : 'unknown', cwd: sanitizeSingleLine(item.cwd, 4096, '', { collapseSpaces: false }), host_id: 'local' });
      if (++count >= cap) break;
    }
  }
  return rows;
}

// The outer task context selects the caller; only the target-host tool argument constrains dispatch.
function localMessageTool(catalog) {
  return catalog.find(tool => {
    const fields = tool?.inputSchema?.properties;
    return tool?.name === 'send_message_to_thread' && typeof tool.namespace === 'string' && tool.namespace &&
      ['threadId', 'prompt','hostId'].every(key => fields?.[key]?.type === 'string') &&
      (fields.hostId.const === undefined || fields.hostId.const === 'local') &&
      (!fields.hostId.enum || (Array.isArray(fields.hostId.enum) && fields.hostId.enum.includes('local')));
  });
}

export const desktopCompatible = catalog => Boolean(localMessageTool(catalog) && catalog.some(tool =>
  tool?.name === 'list_threads' && typeof tool.namespace === 'string' && tool.namespace));

/**
 * Send a native visible prompt to the exact Codex task selected by the caller.
 * Never retry this function automatically: the Desktop tool has no documented
 * idempotency guarantee. On transport loss deliveryUnknown is set on the error.
 */
async function sendNativeToCodex({ pipePath, contextThreadId, threadId, message, turnId, callId, signal, catalog, timeoutMs = 30000, connectTimeoutMs }) {
  throwIfDesktopStopped(signal, 'send_message_to_thread');
  requiredText(contextThreadId, 'Registered Codex context task id');
  requiredText(threadId, 'Selected Codex task id');
  requiredText(message, 'Message');
  if (!Number.isFinite(timeoutMs)) {
    throw new RangeError('Codex Desktop request timeout must be a finite number.');
  }
  if (timeoutMs <= 0) {
    throw preConnectTimeoutError('send_message_to_thread', 0);
  }
  beforeWrite(signal);
  const startedAt = monotonicNow();
  const resolvedCatalog = catalog ?? await listCodexTools(pipePath, { signal, timeoutMs, connectTimeoutMs });
  const tool = localMessageTool(resolvedCatalog);
  if (!tool) throw failure('Codex Desktop message tool has an unsupported input schema: cannot pin the target host to local. Use a Desktop build with target-host support.', 'protocol_incompatible');
  let callTimeoutMs = timeoutMs;
  if (!catalog) {
    throwIfDesktopStopped(signal, 'send_message_to_thread');
    beforeWrite(signal);
    const elapsedExact = Math.max(0, monotonicNow() - startedAt);
    const rem = timeoutMs - elapsedExact;
    if (rem <= 0) {
      throw Object.assign(new Error('Codex Desktop did not accept the connection before the local request timeout.'), {
        code: 'DESKTOP_TIMEOUT',
        reason: 'route_unverified',
        wrote: false,
        phase: 'connect',
        rpcMethod: 'send_message_to_thread',
        elapsedMs: Math.round(elapsedExact),
      });
    }
    callTimeoutMs = rem;
  }
  const result = await request(pipePath, 'tools/call', {
    arguments: { threadId, hostId: 'local', prompt: message },
    callerSource: 'codex',
    callId: callId ?? `bridge-call-${randomUUID()}`,
    namespace: tool.namespace,
    threadId: contextThreadId,
    tool: tool.name,
    turnId: turnId ?? `bridge-turn-${randomUUID()}`,
  }, { timeoutMs: callTimeoutMs, connectTimeoutMs, mutating: true, signal });
  if (!appToolResult(result)) {
    throw unconfirmedReply('Codex Desktop', 'send_message_to_thread returned an invalid tool result');
  }
  if (!result.success) {
    // An unsuccessful tool result does not prove the prompt was refused before acceptance.
    throw unconfirmedReply('Codex Desktop', 'send_message_to_thread returned success: false');
  }
  return result;
}

export async function listCodexChats(options = {}) {
  return options.sshHostAlias !== undefined ? listSshCodexChats(options) : listNativeCodexChats(options);
}

export async function sendToCodex(options = {}) {
  return options.sshHostAlias !== undefined ? sendSshCodex(options) : sendNativeToCodex(options);
}
