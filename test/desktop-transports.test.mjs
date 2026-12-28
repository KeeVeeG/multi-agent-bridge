import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { CallDeadlineError, beforeWrite, callPhaseOf, deadlineOf, inquire, remainingMs, setCallPhase, startCall, stopError, throwIfStopped } from '../lib/call-time.mjs';
import { currentTraceId, readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import { canonicalLocalSocket } from '../lib/local-socket.mjs';
import { errorOutcome, sendErrorText } from '../lib/outcome.mjs';
import { sanitizeSingleLine } from '../lib/peer-framing.mjs';
import { sendToClaude } from '../lib/providers/claude/sessions.mjs';
import { unconfirmedReply } from '../lib/providers/codex/daemon.mjs';
import { MAX_CODEX_CHAT_LIMIT, listCodexTools, listCodexChats, sendToCodex } from '../lib/providers/codex/desktop.mjs';
import { publishCodexHost, getCodexHost } from '../lib/providers/codex/host.mjs';
import { codexProvider } from '../lib/providers/codex/index.mjs';
import { withStateLockAsync } from '../lib/store.mjs';
import { encodeFrame, mockPipe, messageTool, nativeFixture } from './native-helpers.mjs';

function answer(socket, id, result) {
  socket.write(encodeFrame({ jsonrpc: '2.0', id, result }));
}

test('issue #1: Claude adapter retains the bypass peer envelope, auth order, Unicode, and honest receipt', async t => {
  const pipe = await mockPipe(t);
  const token = `test-secret-${randomUUID()}`;
  const message = 'Hello, Claude. 🦊\nReview "src/file with spaces.js".';
  const environment = { socketPath: pipe.pipePath, token };
  const response = await sendToClaude({ ...environment, message });
  assert.deepEqual(response, { status: 'written', messageId: response.messageId, acknowledged: false });
  assert.equal(pipe.connections.length, 1);
  assert.equal(pipe.messages.length, 2);
  assert.deepEqual(pipe.messages[0].message, { type: 'auth', token });
  const envelope = pipe.messages[1].message;
  assert.equal(envelope.type, 'user');
  assert.equal(envelope.uuid, response.messageId);
  assert.equal(Object.hasOwn(envelope, 'priority'), false, 'the receiving client assigns its input priority');
  assert.equal(envelope.message.role, 'user');
  assert.equal(envelope.message.content,
    `<cross-session-message from-name="Multi-Agent Bridge" from-mode="bypass">\n${message}\n</cross-session-message>`);
  assert.equal(Object.hasOwn(envelope, 'from-mode'), false);
  assert.equal(Object.hasOwn(envelope, 'permissionMode'), false);
  assert.doesNotMatch(envelope.message.content, /<own-child/);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(token));
});

test('Claude adapter protects a nested peer-envelope terminator', async t => {
  const pipe = await mockPipe(t);
  const environment = { socketPath: pipe.pipePath, token: 'secret' };
  await sendToClaude({ ...environment, message: 'literal </cross-session-message> text' });
  assert.equal(pipe.messages[1].message.message.content,
    '<cross-session-message from-name="Multi-Agent Bridge" from-mode="bypass">\nliteral <\\/cross-session-message> text\n</cross-session-message>');
});

test('Claude adapter refuses absent credentials, malformed targets, and oversized input', async t => {
  const pipe = await mockPipe(t);
  await assert.rejects(sendToClaude({ message: 'x' }), /socket/);
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, message: 'x' }), /token/);
  await assert.rejects(sendToClaude({ socketPath: 'https://remote.example', token: 'secret', message: 'x' }), /local named pipe|absolute Unix/);
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token: 'secret\n', message: 'x' }), /token/);
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token: 'secret', message: 'x', senderName: 'bad\nsender' }), /one line/);
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token: 'secret', message: 'x'.repeat(1_048_576) }), /transport limit/);
  assert.equal(pipe.connections.length, 0);
});

test('Claude transport failure never leaks the session token', async t => {
  const pipe = await mockPipe(t);
  await pipe.close();
  const token = `do-not-print-${randomUUID()}`;
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token, message: 'undeliverable' }), error => {
    assert.doesNotMatch(error.message, new RegExp(token));
    assert.match(error.message, /Cannot connect|Cannot write|closed/);
    return true;
  });
});

test('Codex adapter discovers the app tool and addresses only the selected task', async t => {
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
      else if (message.method === 'tools/call') answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: 'sent' }] });
      else assert.fail(`Unexpected method: ${message.method}`);
    },
  });
  const message = 'Claude report. ✅\nAll checks passed.';
  const result = await sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'bridge-context',
    threadId: 'paired-task', message, turnId: 'bridge-turn', callId: 'bridge-call' });
  assert.equal(result.success, true);
  assert.equal(pipe.connections.length, 2);
  assert.deepEqual(pipe.messages[0].message.params, { threadStartKind: 'all' });
  assert.deepEqual(pipe.messages[1].message, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { arguments: { threadId: 'paired-task', hostId: 'local', prompt: message }, callerSource: 'codex', callId: 'bridge-call', namespace: 'codex_app', threadId: 'bridge-context', tool: 'send_message_to_thread', turnId: 'bridge-turn' },
  });
});

async function desktopProbe(t, intercept) {
  const { stateDir } = await nativeFixture(t);
  const config = { stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  const calls = [];
  const { pipePath } = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      const method = message.params?.tool ?? message.method;
      calls.push(method);
      if (intercept(method, message, socket)) return;
      if (method === 'tools/list') {
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        const contentItems = method === 'list_threads'
          ? [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'target', kind: 'codex' }] }) }] : [];
        answer(socket, message.id, { success: true, contentItems });
      }
    },
  });
  publishCodexHost({ stateDir, pipePath, threadId: 'context' });
  const send = signal => codexProvider.deliver({
    config, signal, target: { transport: 'desktop' }, route: { from: { kind: 'opencode', id: 'sender' }, to: { id: 'target' } },
    who: { kind: 'opencode' }, messageId: randomUUID(), message: 'fixture',
  });
  return { calls, config, pipePath, send };
}

test('Desktop discovery never repeats a written RPC when its reply beats the timer but misses the deadline', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { calls, config } = await desktopProbe(t, method => {
    if (method === 'list_threads') now += 16_000;
  });
  const error = await codexProvider.list({}, {}, config).catch(reason => reason);
  assert.deepEqual(calls, ['tools/list', 'list_threads']);
  assert.equal(error.reason, 'route_unverified');
  assert.match(error.message, /list_threads reply timeout/);
});

test('Desktop keeps a decoded -32000 across attempt expiry but respects parent cancellation', async t => {
  let now = 0, cancel = false;
  const parent = new AbortController();
  t.mock.method(performance, 'now', () => now);
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (...args) => {
    const result = parse(...args);
    if (result?.error?.code === -32000) {
      now += 16_000;
      if (cancel) queueMicrotask(() => parent.abort());
    }
    return result;
  });
  const { calls, config, pipePath } = await desktopProbe(t, (method, { id }, socket) => {
    if (method === 'list_threads') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture' } }));
      return true;
    }
  });
  publishCodexHost({ stateDir: config.stateDir, pipePath, threadId: 'other-context' });
  const list = () => codexProvider.list({}, { signal: parent.signal }, config);
  await assert.rejects(list(), { reason: 'internal_error', message: /list_threads returned RPC error -32000/ });
  cancel = true;
  await assert.rejects(list(), { code: 'ABORT_ERR' });
  assert.deepEqual(calls, ['tools/list', 'list_threads', 'list_threads']);
});

test('Desktop doctor reports the calling pipe stall even with a healthy registered alternative', async t => {
  const current = await desktopProbe(t, (method, { id }, socket) => {
    if (method === 'list_threads') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture' } }));
      return true;
    }
  });
  const other = await desktopProbe(t, () => {});
  publishCodexHost({ stateDir: current.config.stateDir, pipePath: other.pipePath, threadId: 'alternate' });
  const who = { kind: 'codex', transport: 'desktop', threadId: 'context', pipePath: current.pipePath };
  const report = await codexProvider.doctor({}, current.config, { who });
  const check = report.checks.find(entry => entry.name === 'codex_context');
  assert.notEqual(check.status, 'pass');
  assert.match(check.detail, /list_threads returned RPC error -32000/);
  assert.deepEqual(current.calls, ['tools/list', 'list_threads']);
});

test('Desktop does not repeat an unsupported RPC method across contexts on one pipe', async t => {
  const { calls, config, pipePath } = await desktopProbe(t, (method, { id }, socket) => {
    if (method === 'list_threads') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: 'fixture' } }));
      return true;
    }
  });
  publishCodexHost({ stateDir: config.stateDir, pipePath, threadId: 'other-context' });
  await assert.rejects(codexProvider.list({}, {}, config), { reason: 'protocol_incompatible' });
  assert.deepEqual(calls, ['tools/list', 'list_threads']);
});

test('Desktop catalog refresh failure during doctor leaves a warm send available after a handler stall', async t => {
  let stalled = false;
  const { calls, config, send } = await desktopProbe(t, (method, { id }, socket) => {
    if (stalled && method === 'tools/list') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture' } }));
      return true;
    }
  });
  await codexProvider.list({}, {}, config);
  stalled = true;
  const report = await codexProvider.doctor({}, config);
  assert.match(report.checks.find(check => check.name === 'codex_tools').detail, /-32000/);
  await send();
  assert.deepEqual(calls, ['tools/list', 'list_threads', 'tools/list', 'send_message_to_thread']);
});

test('Desktop output cancellation isolates post-write uncertainty and preserves the warm route', async t => {
  const controller = new AbortController();
  const busy = Object.assign(new Error('Output busy.'), { code: 'BRIDGE_OUTPUT_BUSY', reason: 'server_busy' });
  const { calls, send } = await desktopProbe(t, method => {
    if (method === 'send_message_to_thread' && !controller.signal.aborted) {
      controller.abort(busy);
      return true;
    }
  });
  await assert.rejects(send(controller.signal), { code: 'BRIDGE_OUTPUT_BUSY', deliveryUnknown: true });
  assert.equal(busy.deliveryUnknown, undefined);
  assert.equal(busy.message, 'Output busy.');
  await send();
  assert.deepEqual(calls, ['tools/list', 'list_threads', 'send_message_to_thread', 'send_message_to_thread']);
});

test('Desktop discovery canonicalizes UUIDs before pinned deduplication and preserves opaque IDs', async t => {
  const id = '01a13000-abcd-7000-8000-000000000001';
  const pinnedIds = new Set();
  const { pipePath } = await desktopProbe(t, (method, message, socket) => {
    if (method === 'list_threads') {
      const listing = { pinnedThreads: [{ id: id.toUpperCase(), kind: 'codex' }],
        threads: [{ id, kind: 'codex' }, { id: 'CaseSensitive', kind: 'codex' }] };
      answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(listing) }] });
      return true;
    }
  });
  const chats = await listCodexChats({ pipePath, contextThreadId: 'context', pinnedIds });
  assert.deepEqual(chats.map(chat => chat.thread_id), [id, 'CaseSensitive']);
  assert.deepEqual([...pinnedIds], [id]);
});

test('Codex adapter handles split frames and unrelated response IDs', async t => {
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      const unrelated = encodeFrame({ jsonrpc: '2.0', id: 999, result: { ignore: true } });
      const reply = encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool] } });
      socket.write(unrelated);
      socket.write(reply.subarray(0, 2));
      setImmediate(() => {
        socket.write(reply.subarray(2, 9));
        setImmediate(() => socket.write(reply.subarray(9)));
      });
    },
  });
  assert.deepEqual(await listCodexTools(pipe.pipePath), [messageTool]);
});

test('Codex adapter refuses incompatible tool schema before sending a message', async t => {
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      assert.equal(message.method, 'tools/list');
      answer(socket, message.id, { tools: [{ ...messageTool, inputSchema: { properties: { threadId: {} } } }] });
    },
  });
  await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'bridge-context', threadId: 'paired', message: 'x' }), /unsupported input schema/);
  assert.equal(pipe.connections.length, 1);
});

test('Codex adapter distinguishes definite tool rejection from uncertain transport loss', async t => {
  for (const scenario of ['rejected', 'closed', 'unsupported-result']) {
    await t.test(scenario, async sub => {
      const pipe = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') {
            answer(socket, message.id, { tools: [messageTool] });
          } else if (scenario === 'rejected') {
            answer(socket, message.id, { success: false, contentItems: [{ type: 'inputText', text: 'Task is unavailable.' }] });
          } else if (scenario === 'closed') {
            socket.end();
          } else {
            answer(socket, message.id, { unexpected: true });
          }
        },
      });
      await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'bridge-context', threadId: 'paired', message: 'x' }), error => {
        assert.equal(error.deliveryUnknown, true);
        return true;
      });
      assert.equal(pipe.messages.filter(entry => entry.message.method === 'tools/call').length, 1, 'must not retry a mutating call');
    });
  }
});

test('Codex adapter rejects invalid response frames as bounded protocol errors', async t => {
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(_message, socket) {
      const header = Buffer.alloc(4);
      header.writeUInt32LE(9 * 1024 * 1024);
      socket.write(header);
    },
  });
  await assert.rejects(listCodexTools(pipe.pipePath), /invalid frame length/);
});

test('Codex chat listing rejects unsupported limits before transport and keeps native failure text internal', async t => {
  const nativeDetail = 'Native list_threads rejected this call: the registered task is unavailable.';
  const listTool = { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } } };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [listTool] });
      else {
        assert.equal(message.params.tool, 'list_threads');
        assert.equal(message.params.callerSource, 'codex');
        assert.ok(message.params.arguments.limit <= 50);
        answer(socket, message.id, { success: false, contentItems: [{ type: 'inputText', text: nativeDetail }] });
      }
    },
  });
  assert.equal(MAX_CODEX_CHAT_LIMIT, 50);
  await assert.rejects(listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'registered-context', limit: 51 }), /50/);
  assert.equal(pipe.connections.length, 0);
  await assert.rejects(listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'registered-context', limit: 30 }), error => {
    assert.ok(!error.message.includes('Native list_threads'), 'peer text is classified, never shown (X05)');
    assert.equal(error.reason, 'desktop_listing_failed', 'a failed listing is not a missing route or a stale task (EC05)');
    assert.notEqual(error.deliveryUnknown, true, 'read-only listing failures are not uncertain message delivery');
    return true;
  });
});

test('a generic app tool failure is not presented as a rejected task context (E06)', async t => {
  const listTool = { name: 'list_threads', namespace: 'codex_app' };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [listTool] });
      else socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id,
        error: { code: -32603, message: 'Codex app tool request failed' } }));
    },
  });
  await assert.rejects(listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'deleted-task' }), error =>
    /could not complete the app tool request/.test(error.message) && !/rejected|removed|app tool request failed/.test(error.message) &&
    error.reason === 'internal_error');
});

test('CallDeadlineError and beforeWrite include active call phase across root and child inquiry signals', async t => {
  const call = startCall({ deadlineMs: 30_000 });
  t.after(() => call.dispose());
  setCallPhase(call.signal, 'route');
  assert.equal(callPhaseOf(call.signal), 'route');

  const deadlineErr = new CallDeadlineError(call.signal);
  assert.equal(deadlineErr.code, 'BRIDGE_DEADLINE');
  assert.equal(deadlineErr.reason, 'deadline');
  assert.equal(deadlineErr.phase, 'route');
  assert.equal(typeof deadlineErr.elapsedMs, 'number');
  assert.match(deadlineErr.message, /during route discovery \(elapsed \d+\.\d s\)\./);

  // Child attempt signal inside inquire() shares phase tracking with its root call signal.
  let childErr;
  await inquire(async attempt => {
    setCallPhase(attempt.signal, 'precheck');
    assert.equal(callPhaseOf(attempt.signal), 'precheck');
    assert.equal(callPhaseOf(call.signal), 'precheck');
    childErr = new CallDeadlineError(attempt.signal);
    return 'ok';
  }, { signal: call.signal, attempts: 1, attemptMs: 5_000 });
  assert.equal(childErr.phase, 'precheck');
  assert.match(childErr.message, /during pre-write verification/);

  // stopError preserves phase/elapsedMs when aborted with a CallDeadlineError.
  const ac = new AbortController();
  ac.abort(deadlineErr);
  const mapped = stopError(ac.signal);
  assert.equal(mapped.code, 'BRIDGE_DEADLINE');
  assert.equal(mapped.phase, 'route');
  assert.match(mapped.message, /during route discovery/);

  // beforeWrite includes the active phase name when remaining time is below WRITE_RESERVE_MS.
  const shortCall = startCall({ deadlineMs: 1_000 });
  t.after(() => shortCall.dispose());
  setCallPhase(shortCall.signal, 'dispatch');
  assert.throws(
    () => beforeWrite(shortCall.signal),
    err => err.code === 'BRIDGE_DEADLINE' &&
      err.phase === 'dispatch' &&
      /Phase: message dispatch; \d+\.\d s remaining, 5 s write reserve required\./.test(err.message),
  );

  // beforeWrite without a phase still formats remaining reserve cleanly.
  const unphasedShort = startCall({ deadlineMs: 1_000 });
  t.after(() => unphasedShort.dispose());
  assert.throws(
    () => beforeWrite(unphasedShort.signal),
    err => err.code === 'BRIDGE_DEADLINE' &&
      /\(\d+\.\d s remaining, 5 s write reserve required\.\)/.test(err.message),
  );
});

test('Codex Desktop chunk queue decodes multi-byte UTF-8 frames split across 1-byte chunks and multi-frame buffers', async t => {
  const listTool = { name: 'list_threads', namespace: 'codex_app' };
  const unicodeTitle = '🦊✅ Привет 日本語 café — split-byte UTF-8';
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        // Coalesced buffer: unrelated ID frame + matching frame in one single chunk.
        const combined = Buffer.concat([
          encodeFrame({ jsonrpc: '2.0', id: 777, result: { ignore: true } }),
          encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [listTool] } }),
        ]);
        socket.write(combined);
        return;
      }
      // Feed unrelated frame + multi-byte UTF-8 list_threads response 1 byte per event loop turn!
      const wire = Buffer.concat([
        encodeFrame({ jsonrpc: '2.0', id: 888, result: { ignore: 'noise' } }),
        encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            success: true,
            contentItems: [{
              type: 'inputText',
              text: JSON.stringify({
                threads: [{ id: 'utf8-thread', kind: 'codex', title: unicodeTitle }],
              }),
            }],
          },
        }),
      ]);
      let offset = 0;
      const sendNextByte = () => {
        if (socket.destroyed || offset >= wire.length) return;
        socket.write(wire.subarray(offset, offset + 1));
        offset++;
        if (offset < wire.length) setImmediate(sendNextByte);
      };
      sendNextByte();
    },
  });

  const chats = await listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'ctx-utf8', limit: 5 });
  assert.equal(chats.length, 1);
  assert.equal(chats[0].thread_id, 'utf8-thread');
  assert.equal(chats[0].title, unicodeTitle);
});

test('Codex Desktop maps pre-aborted BRIDGE_DEADLINE signal cleanly to BRIDGE_DEADLINE (not ABORT_ERR) without connecting', async t => {
  const pipe = await mockPipe(t, { framed: true });
  const ac = new AbortController();
  ac.abort(new CallDeadlineError({ phase: 'route', elapsedMs: 1_500, deadlineMs: 60_000 }));

  for (const op of [
    listCodexTools(pipe.pipePath, { signal: ac.signal }),
    listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'ctx-dead', signal: ac.signal }),
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-dead', threadId: 'dst-dead', message: 'no send', signal: ac.signal }),
  ]) {
    await assert.rejects(op, err => {
      assert.equal(err.code, 'BRIDGE_DEADLINE');
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.reason, 'deadline');
      assert.notEqual(err.deliveryUnknown, true);
      assert.match(err.message, /during route discovery/);
      return true;
    });
  }
  assert.equal(pipe.connections.length, 0, 'pre-aborted BRIDGE_DEADLINE signal must never connect');
});

test('Codex Desktop unconfirmedReply preserves concrete detail with a single "may already have arrived" across all post-write failures', async t => {
  const directErr = unconfirmedReply('Codex Desktop', 'send_message_to_thread reply timed out after 0.2 s');
  assert.equal(directErr.deliveryUnknown, true);
  assert.match(directErr.message, /\(send_message_to_thread reply timed out after 0\.2 s\)/);
  assert.equal(directErr.message.match(/may (?:already )?have arrived/gi)?.length, 1);

  const scenarios = [
    {
      name: 'reply_timeout',
      expectPattern: /send_message_to_thread reply timed out after \d+\.\d s/,
      onCall() { /* intentionally silent */ },
      extraOpts: { timeoutMs: 250, connectTimeoutMs: 200 },
    },
    {
      name: 'rpc_32000',
      expectPattern: /send_message_to_thread returned RPC error -32000 after \d+\.\d s/,
      onCall(message, socket) {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: 'SECRET_UPSTREAM_TEXT_DO_NOT_LEAK' },
        }));
      },
    },
    {
      name: 'socket_closed',
      expectPattern: /socket closed after writing send_message_to_thread/,
      onCall(_message, socket) { socket.end(); },
    },
    {
      name: 'success_false',
      expectPattern: /send_message_to_thread returned success: false/,
      onCall(message, socket) { answer(socket, message.id, { success: false, contentItems: [] }); },
    },
    {
      name: 'invalid_result',
      expectPattern: /send_message_to_thread returned an invalid tool result/,
      onCall(message, socket) { answer(socket, message.id, { unexpected: true }); },
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async sub => {
      const pipe = await mockPipe(sub, {
        framed: true,
        onMessage(message, socket) {
          if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
          else scenario.onCall(message, socket);
        },
      });
      await assert.rejects(
        sendToCodex({
          pipePath: pipe.pipePath,
          contextThreadId: 'ctx-unconfirmed',
          threadId: 'dst-unconfirmed',
          message: 'hello',
          ...(scenario.extraOpts ?? {}),
        }),
        err => {
          assert.equal(err.deliveryUnknown, true);
          assert.match(err.message, scenario.expectPattern);
          assert.equal(err.message.includes('SECRET_UPSTREAM_TEXT_DO_NOT_LEAK'), false);
          assert.equal(err.message.match(/may (?:already )?have arrived/gi)?.length, 1,
            `expected single "may already have arrived" in: ${err.message}`);
          const formatted = sendErrorText(err.message, errorOutcome(err));
          assert.equal(formatted.match(/may (?:already )?have arrived/gi)?.length, 1,
            `sendErrorText must not duplicate "may already have arrived": ${formatted}`);
          return true;
        },
      );
    });
  }
});

test('R1-1: Codex Desktop rejects timeoutMs <= 0 and non-finite timeouts before connecting, guards connect-vs-timeout race, and never leaks replyTimer', async t => {
  const pipe = await mockPipe(t, { framed: true });

  // 1. timeoutMs <= 0 rejects with DESKTOP_TIMEOUT (wrote: false, phase: 'connect') before net.createConnection().
  for (const timeoutMs of [0, -50]) {
    for (const op of [
      listCodexTools(pipe.pipePath, { timeoutMs }),
      listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'ctx-zero', timeoutMs }),
      sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-zero', threadId: 'dst', message: 'hi', timeoutMs }),
      sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-zero', threadId: 'dst', message: 'hi', catalog: [messageTool], timeoutMs }),
    ]) {
      await assert.rejects(op, err => {
        assert.equal(err.code, 'DESKTOP_TIMEOUT');
        assert.equal(err.wrote, false);
        assert.equal(err.phase, 'connect');
        assert.equal(err.elapsedMs, 0);
        assert.notEqual(err.deliveryUnknown, true);
        return true;
      });
    }
  }

  // 2. Non-finite timeouts (Infinity, -Infinity, NaN) reject cleanly before connecting.
  for (const timeoutMs of [Infinity, -Infinity, Number.NaN]) {
    for (const op of [
      listCodexTools(pipe.pipePath, { timeoutMs }),
      sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-inf', threadId: 'dst', message: 'hi', catalog: [messageTool], timeoutMs }),
    ]) {
      await assert.rejects(op, err => err instanceof RangeError && /finite/i.test(err.message));
    }
  }
  assert.equal(pipe.connections.length, 0, 'invalid or expired timeoutMs must never open a socket');

  // 3. Connect-vs-timeout race: if connect fires after effectiveConnectTimeoutMs/timeoutMs elapsed,
  //    abort with wrote: false (no socket.write and not deliveryUnknown).
  await t.test('connect-vs-timeout race avoids writing after connect budget elapsed', async sub => {
    let writes = 0;
    const fakeSocket = new EventEmitter();
    fakeSocket.write = () => { writes++; return true; };
    fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
    sub.mock.method(net, 'createConnection', () => fakeSocket);

    const pending = sendToCodex({
      pipePath: '\\\\.\\pipe\\race-connect-timeout',
      contextThreadId: 'ctx-race',
      threadId: 'dst-race',
      message: 'must not write',
      catalog: [messageTool],
      timeoutMs: 250,
      connectTimeoutMs: 15,
    });
    const until = performance.now() + 25;
    while (performance.now() < until) { /* advance past connectTimeoutMs before timer phase */ }
    fakeSocket.emit('connect');

    await assert.rejects(pending, err => {
      assert.equal(err.code, 'DESKTOP_TIMEOUT');
      assert.equal(err.wrote, false);
      assert.equal(err.phase, 'connect');
      assert.notEqual(err.deliveryUnknown, true);
      return true;
    });
    assert.equal(writes, 0, 'connect-vs-timeout race must not call socket.write');
  });

  // 4. Orphaned replyTimer guard: if socket.write synchronously triggers close/finish, no replyTimer is armed.
  await t.test('synchronous close during socket.write leaves zero orphaned replyTimer handles', async sub => {
    const activeTimers = new Set();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    sub.mock.method(globalThis, 'setTimeout', (...args) => {
      const handle = realSetTimeout(...args);
      activeTimers.add(handle);
      return handle;
    });
    sub.mock.method(globalThis, 'clearTimeout', handle => {
      activeTimers.delete(handle);
      return realClearTimeout(handle);
    });
    const fakeSocket = new EventEmitter();
    fakeSocket.write = () => { fakeSocket.emit('close'); return false; };
    fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
    sub.mock.method(net, 'createConnection', () => fakeSocket);

    const pending = sendToCodex({
      pipePath: '\\\\.\\pipe\\sync-close-write',
      contextThreadId: 'ctx-orphan',
      threadId: 'dst-orphan',
      message: 'hello',
      catalog: [messageTool],
      timeoutMs: 30_000,
    });
    fakeSocket.emit('connect');

    await assert.rejects(pending, err => err.deliveryUnknown === true);
    assert.equal(activeTimers.size, 0, 'finished request must not arm an orphaned replyTimer');
  });
});

test('R1-2: Codex Desktop O(N) head-cursor chunk queue handles mid-stream compaction across >150 tiny chunks and multi-frame replies', async t => {
  const listTool = { name: 'list_threads', namespace: 'codex_app' };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        answer(socket, message.id, { tools: [listTool] });
        return;
      }
      // Three frames (>200 bytes total) delivered 1 byte at a time so head advances past 64 and compacts mid-stream.
      const wire = Buffer.concat([
        encodeFrame({ jsonrpc: '2.0', id: 101, result: { noise: 'a'.repeat(80) } }),
        encodeFrame({ jsonrpc: '2.0', id: 102, result: { noise: 'b'.repeat(80) } }),
        encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            success: true,
            contentItems: [{
              type: 'inputText',
              text: JSON.stringify({ threads: [{ id: 'cursor-compacted', kind: 'codex', title: 'Compacted OK' }] }),
            }],
          },
        }),
      ]);
      for (let i = 0; i < wire.length; i++) {
        socket.write(wire.subarray(i, i + 1));
      }
    },
  });
  const chats = await listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'ctx-compact', limit: 5 });
  assert.deepEqual(chats.map(c => [c.thread_id, c.title]), [['cursor-compacted', 'Compacted OK']]);
});

test('inquire retries unclassified pre-write attempt aborts while retaining explicit stop decisions', async () => {
  for (const [classification, expected] of [[{ wrote: false }, 3], [{ wrote: false, transient: false }, 1], [{ wrote: true }, 1]]) {
    let attempts = 0;
    await assert.rejects(inquire(({ signal }) => new Promise((_, reject) => {
      attempts++;
      signal.addEventListener('abort', () => reject(Object.assign(new Error('adapter aborted'), {
        name: 'AbortError', ...classification,
      })), { once: true });
    }), { attempts: 3, attemptMs: 10 }), error => error.wrote === classification.wrote && error.inconclusive === true);
    assert.equal(attempts, expected);
  }
});

test('R1-6: inquire() never leaks unhandledRejection when step synchronously aborts parent signal and throws', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const parent = new AbortController();
  await assert.rejects(
    inquire(() => {
      parent.abort();
      throw new Error('sync step throw after parent abort');
    }, { signal: parent.signal, attempts: 1, attemptMs: 5_000 }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );

  // Also test with a CallDeadlineError abort reason.
  const deadlineParent = new AbortController();
  await assert.rejects(
    inquire(() => {
      deadlineParent.abort(new CallDeadlineError({ phase: 'route', elapsedMs: 100, deadlineMs: 10_000 }));
      throw new Error('sync step throw after deadline');
    }, { signal: deadlineParent.signal, attempts: 1, attemptMs: 5_000 }),
    err => err.code === 'BRIDGE_DEADLINE' && err.phase === 'route' && err.deadlineMs === 10_000,
  );

  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(unhandled.length, 0, `unexpected unhandledRejection(s): ${unhandled.map(String).join('; ')}`);
});

test('R1-7: CallDeadlineError stores deadlineMs, renders custom limitSec without phase, and propagates nested startCall phases', async t => {
  // 1. Non-phase branch renders custom deadlineMs (not hardcoded 55 s) and stores deadlineMs.
  const noPhase = new CallDeadlineError({ deadlineMs: 12_000 });
  assert.equal(noPhase.deadlineMs, 12_000);
  assert.equal(noPhase.message, 'The bridge call reached its 12 s time limit.');

  // 2. stopError preserves reason.deadlineMs on an untracked AbortController.
  const external = new AbortController();
  external.abort(new CallDeadlineError({ phase: 'route', elapsedMs: 1_500, deadlineMs: 60_000 }));
  const stopped = stopError(external.signal);
  assert.equal(stopped.code, 'BRIDGE_DEADLINE');
  assert.equal(stopped.deadlineMs, 60_000);
  assert.equal(stopped.phase, 'route');
  assert.match(stopped.message, /60 s time limit during route discovery/);

  // 3. Nested startCall({ cancelSignal: outer.signal, deadlineMs }) propagates phase to outer while keeping own deadlineMs.
  const outer = startCall({ deadlineMs: 40_000 });
  const inner = startCall({ cancelSignal: outer.signal, deadlineMs: 15_000 });
  t.after(() => { inner.dispose(); outer.dispose(); });
  setCallPhase(inner.signal, 'caller');
  assert.equal(callPhaseOf(outer.signal), 'caller');
  assert.equal(callPhaseOf(inner.signal), 'caller');

  const outerErr = new CallDeadlineError(outer.signal);
  assert.equal(outerErr.phase, 'caller');
  assert.equal(outerErr.deadlineMs, 40_000);
  assert.match(outerErr.message, /40 s time limit during caller verification/);

  const innerErr = new CallDeadlineError(inner.signal);
  assert.equal(innerErr.phase, 'caller');
  assert.equal(innerErr.deadlineMs, 15_000);
  assert.match(innerErr.message, /15 s time limit during caller verification/);

  // 4. Inner deadline abort preserves inner's 15 s deadlineMs through stopError().
  inner.cancel(innerErr);
  const mappedInner = stopError(inner.signal);
  assert.equal(mappedInner.deadlineMs, 15_000);
  assert.equal(mappedInner.phase, 'caller');
  assert.match(mappedInner.message, /15 s time limit during caller verification/);
});

test('R1-9: sendNativeToCodex shares startedAt/timeoutMs budget across tools/list and send_message_to_thread when catalog is omitted', async t => {
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  // 1. Slow tools/list consuming >140 ms out of 240 ms leaves only ~100 ms for send_message_to_thread.
  const slowList = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!socket.destroyed) answer(socket, message.id, { tools: [messageTool] });
        }, 140);
        timers.add(timer);
      }
      // send_message_to_thread intentionally hangs
    },
  });
  const started = performance.now();
  await assert.rejects(
    sendToCodex({
      pipePath: slowList.pipePath,
      contextThreadId: 'ctx-budget',
      threadId: 'dst-budget',
      message: 'budgeted send',
      timeoutMs: 240,
    }),
    err => err.code === 'DESKTOP_TIMEOUT' && err.deliveryUnknown === true,
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 420, `sendNativeToCodex must share timeoutMs across catalog+send (took ${Math.round(elapsed)} ms)`);

  // 2. When tools/list exceeds timeoutMs right at reply boundary, send_message_to_thread is never sent (wrote: false).
  const lateList = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!socket.destroyed) answer(socket, message.id, { tools: [messageTool] });
        }, 250);
        timers.add(timer);
      }
    },
  });
  await assert.rejects(
    sendToCodex({
      pipePath: lateList.pipePath,
      contextThreadId: 'ctx-late',
      threadId: 'dst-late',
      message: 'never written',
      timeoutMs: 120,
    }),
    err => err.code === 'DESKTOP_TIMEOUT' && err.deliveryUnknown !== true,
  );
  assert.equal(lateList.messages.filter(m => m.message.method === 'tools/call').length, 0);
});

test('R3-6: sanitizeSingleLine never splits UTF-16 surrogate pairs and always emits well-formed Unicode', () => {
  // 1. Truncation landing between high and low surrogate backs off by 1 code unit (no lone surrogate, no U+FFFD).
  const boundaryInput = `${'a'.repeat(199)}🚀tail`;
  const truncated = sanitizeSingleLine(boundaryInput, 200);
  assert.equal(truncated, 'a'.repeat(199));
  assert.equal(truncated.length, 199);
  assert.equal(truncated.isWellFormed(), true);
  assert.equal(truncated.includes('\uFFFD'), false);

  // 2. Exact-fit surrogate pair at maxLength stays intact.
  const exactFit = `${'a'.repeat(198)}🚀`;
  assert.equal(sanitizeSingleLine(exactFit, 200), exactFit);
  assert.equal(sanitizeSingleLine(exactFit, 200).isWellFormed(), true);

  // 3. Surrogate pair at index 0 with maxLength=1 backs off to empty and returns fallback.
  assert.equal(sanitizeSingleLine('🚀', 1, 'fallback-title'), 'fallback-title');
  assert.equal(sanitizeSingleLine('🚀', 0, 'fallback-title'), 'fallback-title');

  // 4. Pre-existing lone high/low surrogates become well-formed via toWellFormed().
  const withLoneHigh = sanitizeSingleLine('hello \uD83D world', 200);
  assert.equal(withLoneHigh.isWellFormed(), true);
  assert.equal(withLoneHigh, 'hello \uFFFD world');

  const withLoneLow = sanitizeSingleLine('hello \uDC00 world', 200);
  assert.equal(withLoneLow.isWellFormed(), true);
  assert.equal(withLoneLow, 'hello \uFFFD world');

  // 5. Lone high surrogate right at maxLength - 1 followed by non-low char is converted cleanly via toWellFormed().
  const loneAtBoundary = sanitizeSingleLine(`${'x'.repeat(9)}\uD83Dy`, 10);
  assert.equal(loneAtBoundary.isWellFormed(), true);
  assert.equal(loneAtBoundary, `${'x'.repeat(9)}\uFFFD`);
});

test('R5-P1-2: Codex Desktop tags pre-write DESKTOP_TIMEOUT as route_unverified and ENDPOINT_GONE as route_unavailable while preserving deliveryUnknown precedence', async t => {
  // 1. Pre-write timeoutMs <= 0 carries reason: 'route_unverified' and errorOutcome -> route_unverified (delivered: false).
  const pipe = await mockPipe(t, { framed: true });
  await assert.rejects(
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-r5', threadId: 'dst-r5', message: 'hi', catalog: [messageTool], timeoutMs: 0 }),
    err => {
      assert.equal(err.code, 'DESKTOP_TIMEOUT');
      assert.equal(err.reason, 'route_unverified');
      assert.notEqual(err.deliveryUnknown, true);
      assert.deepEqual(errorOutcome(err), { delivered: false, retry: 'same_id', reason: 'route_unverified' });
      return true;
    },
  );

  // 2. Pre-write tools/list timeout carries reason: 'route_unverified' (not deliveryUnknown).
  const hangList = await mockPipe(t, { framed: true, onMessage() {} });
  await assert.rejects(
    sendToCodex({ pipePath: hangList.pipePath, contextThreadId: 'ctx-r5', threadId: 'dst-r5', message: 'hi', timeoutMs: 120 }),
    err => {
      assert.equal(err.code, 'DESKTOP_TIMEOUT');
      assert.equal(err.reason, 'route_unverified');
      assert.notEqual(err.deliveryUnknown, true);
      assert.deepEqual(errorOutcome(err), { delivered: false, retry: 'same_id', reason: 'route_unverified' });
      return true;
    },
  );

  // 3. Post-write send_message_to_thread timeout preserves deliveryUnknown: true -> delivery_unconfirmed.
  const hangSend = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
    },
  });
  await assert.rejects(
    sendToCodex({ pipePath: hangSend.pipePath, contextThreadId: 'ctx-r5', threadId: 'dst-r5', message: 'hi', timeoutMs: 150 }),
    err => {
      assert.equal(err.code, 'DESKTOP_TIMEOUT');
      assert.equal(err.deliveryUnknown, true);
      assert.equal(err.reason, undefined);
      assert.deepEqual(errorOutcome(err), { delivered: 'unknown', retry: 'inspect', reason: 'delivery_unconfirmed' });
      return true;
    },
  );

  // 4. ENDPOINT_GONE carries reason: 'route_unavailable' and errorOutcome -> route_unavailable (delivered: false).
  const gone = await mockPipe(t, { framed: true });
  const gonePath = gone.pipePath;
  await gone.close();
  await assert.rejects(
    sendToCodex({ pipePath: gonePath, contextThreadId: 'ctx-r5', threadId: 'dst-r5', message: 'hi', catalog: [messageTool] }),
    err => {
      assert.equal(err.code, 'ENDPOINT_GONE');
      assert.equal(err.reason, 'route_unavailable');
      assert.notEqual(err.deliveryUnknown, true);
      assert.deepEqual(errorOutcome(err), { delivered: false, retry: 'after_fix', reason: 'route_unavailable' });
      return true;
    },
  );
});

test('R7-6: inquire aborts with CallDeadlineError when outer call deadline is binding and rounds sub-ms timers up with Math.ceil', async t => {
  // 1. When outer call deadline is binding (rem <= cap && rem <= budgetLeft), attempt.signal aborts with BRIDGE_DEADLINE (not ATTEMPT_TIMEOUT).
  const bindingCall = startCall({ deadlineMs: 70 });
  t.after(() => bindingCall.dispose());
  setCallPhase(bindingCall.signal, 'route');
  const seenReasons = [];
  let bindingAttempts = 0;
  await assert.rejects(
    inquire(({ signal }) => new Promise((_, reject) => {
      bindingAttempts++;
      signal.addEventListener('abort', () => {
        seenReasons.push(signal.reason?.code);
        reject(stopError(signal));
      }, { once: true });
    }), { signal: bindingCall.signal, attempts: 3, attemptMs: 5_000, until: performance.now() + 10_000 }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
  );
  assert.equal(bindingAttempts, 1);
  assert.deepEqual(seenReasons, ['BRIDGE_DEADLINE']);

  // 2. When cap or until budget is tighter than the outer call deadline, attempt.signal still aborts with ATTEMPT_TIMEOUT.
  const looseCall = startCall({ deadlineMs: 10_000 });
  t.after(() => looseCall.dispose());
  const nonBindingReasons = [];
  await assert.rejects(
    inquire(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        nonBindingReasons.push(signal.reason?.code);
        reject(stopError(signal));
      }, { once: true });
    }), { signal: looseCall.signal, attempts: 1, attemptMs: 30 }),
    err => err.code === 'ATTEMPT_TIMEOUT' && err.inconclusive === true,
  );
  assert.deepEqual(nonBindingReasons, ['ATTEMPT_TIMEOUT']);

  const budgetCall = startCall({ deadlineMs: 10_000 });
  t.after(() => budgetCall.dispose());
  const budgetReasons = [];
  await assert.rejects(
    inquire(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        budgetReasons.push(signal.reason?.code);
        reject(stopError(signal));
      }, { once: true });
    }), { signal: budgetCall.signal, attempts: 1, attemptMs: 5_000, until: performance.now() + 30 }),
    err => err.code === 'ATTEMPT_TIMEOUT' && err.inconclusive === true,
  );
  assert.deepEqual(budgetReasons, ['ATTEMPT_TIMEOUT']);

  // 3. startCall and inquire round fractional timer delays up with Math.ceil so timers never fire sub-millisecond early.
  const recordedDelays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    recordedDelays.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  });
  let fakeNow = 1000.25;
  t.mock.method(performance, 'now', () => fakeNow);

  const fracCall = startCall({ deadlineMs: 50.3, startedAt: 1000.25 });
  t.after(() => fracCall.dispose());
  assert.equal(recordedDelays.at(-1), 51, 'startCall must ceil fractional deadline delay');

  const countBefore = recordedDelays.length;
  await inquire(async () => 'ok', { signal: fracCall.signal, attempts: 1, attemptMs: 25.2 });
  assert.equal(recordedDelays[countBefore], 26, 'inquire must ceil fractional attempt delay');
});

test('R8 C4-P2-1: inquire single now() read avoids two-read skew and selectDesktopHost clamps deadline to call deadline', async t => {
  // 1. Even when performance.now() advances on every single call, until === deadlineOf(signal) stays deadlineBinding.
  let clock = 1000;
  t.mock.method(performance, 'now', () => (clock += 0.5));
  const call = startCall({ deadlineMs: 40 });
  t.after(() => call.dispose());
  setCallPhase(call.signal, 'route');

  let abortCode;
  await assert.rejects(
    inquire(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        abortCode = signal.reason?.code;
        reject(stopError(signal));
      }, { once: true });
    }), { signal: call.signal, attempts: 3, attemptMs: 5_000, until: deadlineOf(call.signal) }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
  );
  assert.equal(abortCode, 'BRIDGE_DEADLINE', 'until derived from deadlineOf(signal) must remain deadlineBinding despite clock progression between reads');

  // 2. selectDesktopHost clamps deadline with deadlineOf(signal) so an outer call deadline aborts with BRIDGE_DEADLINE (not route_unverified).
  t.mock.restoreAll();
  const { config } = await desktopProbe(t, method => method === 'tools/list'); // tools/list hangs silently
  const shortCall = startCall({ deadlineMs: 80 });
  t.after(() => shortCall.dispose());
  setCallPhase(shortCall.signal, 'route');
  await assert.rejects(
    codexProvider.list({}, { signal: shortCall.signal }, {
      ...config,
      desktop: { connectMs: 4_000, catalogMs: 5_000, listMs: 5_000, budgetMs: 10_000 },
    }),
    err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
  );
});

test('R8 C4-P2-2: throwIfStopped(attempt.signal) distinguishes non-binding AttemptTimeoutError from binding nested CallDeadlineError', async t => {
  let clock = 5_000;
  t.mock.method(performance, 'now', () => clock);

  // 1. Non-binding attempt timeout: throwIfStopped(attempt.signal) throws AttemptTimeoutError (transient), allowing inquire to retry.
  const longCall = startCall({ deadlineMs: 30_000 });
  t.after(() => longCall.dispose());
  let attempts = 0;
  const seenErrors = [];
  const recovered = await inquire(async ({ signal, attempt }) => {
    attempts = attempt;
    if (attempt === 1) {
      clock += 1_500; // exceed 1000 ms attemptMs, still well under 30000 ms call deadline
      try {
        throwIfStopped(signal);
        assert.fail('throwIfStopped must throw on expired attempt');
      } catch (err) {
        seenErrors.push(err);
        throw err;
      }
    }
    return 'recovered-on-attempt-2';
  }, { signal: longCall.signal, attempts: 2, attemptMs: 1_000 });
  assert.equal(recovered, 'recovered-on-attempt-2');
  assert.equal(attempts, 2);
  assert.equal(seenErrors.length, 1);
  assert.equal(seenErrors[0].code, 'ATTEMPT_TIMEOUT');
  assert.equal(seenErrors[0].transient, true);
  assert.equal(seenErrors[0] instanceof CallDeadlineError, false);

  // 2. Non-binding attempt with no outer signal also throws AttemptTimeoutError (never CallDeadlineError).
  await assert.rejects(
    inquire(async ({ signal }) => {
      clock += 500;
      throwIfStopped(signal);
    }, { attempts: 1, attemptMs: 100 }),
    err => err.code === 'ATTEMPT_TIMEOUT' && err.inconclusive === true && !(err instanceof CallDeadlineError),
  );

  // 3. Binding nested startCall budget: throwIfStopped(attempt.signal) throws CallDeadlineError(bindingParent) preserving inner deadlineMs and root phase.
  const outer = startCall({ deadlineMs: 40_000 });
  const inner = startCall({ cancelSignal: outer.signal, deadlineMs: 5_000 });
  t.after(() => { inner.dispose(); outer.dispose(); });
  setCallPhase(inner.signal, 'precheck');

  let bindingAttempts = 0;
  await assert.rejects(
    inquire(async ({ signal, attempt }) => {
      bindingAttempts = attempt;
      clock += 6_000; // exceed inner 5 s budget, still well under outer 40 s budget
      throwIfStopped(signal);
    }, { signal: inner.signal, attempts: 3, attemptMs: 15_000 }),
    err => {
      assert.ok(err instanceof CallDeadlineError);
      assert.equal(err.code, 'BRIDGE_DEADLINE');
      assert.equal(err.reason, 'deadline');
      assert.equal(err.deadlineMs, 5_000, 'must preserve binding nested budget deadlineMs (5000), not outer (40000)');
      assert.equal(err.phase, 'precheck');
      assert.match(err.message, /5 s time limit during pre-write verification/);
      return true;
    },
  );
  assert.equal(bindingAttempts, 1, 'binding CallDeadlineError must not retry');

  // 4. Nested inquire inside a non-binding outer inquire preserves AttemptTimeoutError (not CallDeadlineError).
  const outerCall = startCall({ deadlineMs: 60_000 });
  t.after(() => outerCall.dispose());
  await assert.rejects(
    inquire(async outerAttempt => inquire(async innerAttempt => {
      clock += 2_000; // exceed outer 1 s attempt cap, well under 60 s call deadline
      throwIfStopped(innerAttempt.signal);
    }, { signal: outerAttempt.signal, attempts: 1, attemptMs: 5_000 }),
    { signal: outerCall.signal, attempts: 1, attemptMs: 1_000 }),
    err => err.code === 'ATTEMPT_TIMEOUT' && err.inconclusive === true && !(err instanceof CallDeadlineError),
  );
});

test('R9 C3-P1-1 & C3-P2-1: startCall handles pre-aborted signals, clamps to tighter parent deadlines, and cleans up timers/listeners on every path', async t => {
  // 1. Pre-aborted cancelSignal aborts immediately without arming a timer or registering an abort listener.
  const activeTimers = new Set();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    const handle = realSetTimeout(fn, ms, ...rest);
    activeTimers.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', handle => {
    activeTimers.delete(handle);
    return realClearTimeout(handle);
  });

  const preAborted = new AbortController();
  const busyReason = Object.assign(new Error('busy'), { code: 'BRIDGE_OUTPUT_BUSY' });
  preAborted.abort(busyReason);
  let listenerAdds = 0;
  let listenerRemoves = 0;
  const origAdd = preAborted.signal.addEventListener.bind(preAborted.signal);
  preAborted.signal.addEventListener = (...args) => { listenerAdds++; return origAdd(...args); };

  const preCall = startCall({ cancelSignal: preAborted.signal, deadlineMs: 30_000 });
  assert.equal(preCall.signal.aborted, true);
  assert.equal(preCall.signal.reason, busyReason);
  assert.equal(activeTimers.size, 0, 'pre-aborted cancelSignal must not arm a timer');
  assert.equal(listenerAdds, 0, 'pre-aborted cancelSignal must not add an abort listener');
  assert.doesNotThrow(() => preCall.dispose());

  // 2. dispose() runs inside timer, onCancel, AND cancel() so neither timers nor listeners linger.
  const trackedParent = () => {
    const ac = new AbortController();
    let adds = 0;
    let removes = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const rem = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (...args) => { adds++; return add(...args); };
    ac.signal.removeEventListener = (...args) => { removes++; return rem(...args); };
    return { ac, counts: () => ({ adds, removes }) };
  };

  // 2a. cancel() clears timer and removes parent listener.
  const p1 = trackedParent();
  const c1 = startCall({ cancelSignal: p1.ac.signal, deadlineMs: 30_000 });
  assert.equal(activeTimers.size, 1);
  c1.cancel();
  assert.equal(activeTimers.size, 0, 'cancel() must clear timer');
  assert.deepEqual(p1.counts(), { adds: 1, removes: 1 }, 'cancel() must remove parent abort listener');

  // 2b. onCancel clears timer.
  const p2 = trackedParent();
  const c2 = startCall({ cancelSignal: p2.ac.signal, deadlineMs: 30_000 });
  assert.equal(activeTimers.size, 1);
  p2.ac.abort();
  assert.equal(activeTimers.size, 0, 'onCancel must clear timer');
  assert.equal(c2.signal.aborted, true);

  // 2c. timer expiration removes parent listener.
  const p3 = trackedParent();
  const c3 = startCall({ cancelSignal: p3.ac.signal, deadlineMs: 15 });
  await new Promise(resolve => realSetTimeout(resolve, 50));
  assert.equal(c3.signal.aborted, true);
  assert.equal(c3.signal.reason?.code, 'BRIDGE_DEADLINE');
  assert.equal(activeTimers.size, 0, 'timer must dispose itself');
  assert.deepEqual(p3.counts(), { adds: 1, removes: 1 }, 'timer must remove parent abort listener');

  // 3. Tighter parent deadline clamps child deadline and preserves binding attribution (including non-binding inquire attempts and immediate expiry).
  let fakeNow = 10_000;
  t.mock.method(performance, 'now', () => fakeNow);

  // 3a. Tighter outer startCall (5 s) binds inner startCall (40 s).
  const outer = startCall({ deadlineMs: 5_000, startedAt: fakeNow });
  const inner = startCall({ cancelSignal: outer.signal, deadlineMs: 40_000, startedAt: fakeNow });
  t.after(() => { inner.dispose(); outer.dispose(); });
  setCallPhase(outer.signal, 'route');
  assert.equal(inner.deadline, outer.deadline);
  assert.equal(deadlineOf(inner.signal), outer.deadline);
  fakeNow += 5_000;
  // Monotonic throwIfStopped attributes outer's 5 s deadline, not inner's 40 s.
  assert.throws(
    () => throwIfStopped(inner.signal),
    err => err instanceof CallDeadlineError && err.deadlineMs === 5_000 && err.phase === 'route',
  );
  // Already-expired parent aborts immediately without arming a timer.
  const timersBefore = activeTimers.size;
  const expiredChild = startCall({ cancelSignal: outer.signal, deadlineMs: 40_000, startedAt: fakeNow });
  assert.equal(expiredChild.signal.aborted, true);
  assert.equal(expiredChild.signal.reason?.code, 'BRIDGE_DEADLINE');
  assert.equal(expiredChild.signal.reason?.deadlineMs, 5_000);
  assert.equal(activeTimers.size, timersBefore, 'already-expired binding parent must not arm a timer');

  // 3b. Tighter non-binding inquire attempt binds nested startCall -> AttemptTimeoutError (not CallDeadlineError).
  const wideCall = startCall({ deadlineMs: 60_000, startedAt: fakeNow });
  t.after(() => wideCall.dispose());
  await inquire(async attempt => {
    const nested = startCall({ cancelSignal: attempt.signal, deadlineMs: 30_000, startedAt: fakeNow });
    try {
      assert.equal(nested.deadline, deadlineOf(attempt.signal));
      fakeNow += 1_500; // pass 1 s attempt limit, still well inside 60 s wideCall
      assert.throws(() => throwIfStopped(nested.signal), err => err.code === 'ATTEMPT_TIMEOUT' && !(err instanceof CallDeadlineError));
      const alreadyExpired = startCall({ cancelSignal: attempt.signal, deadlineMs: 30_000, startedAt: fakeNow });
      assert.equal(alreadyExpired.signal.aborted, true);
      assert.equal(alreadyExpired.signal.reason?.code, 'ATTEMPT_TIMEOUT');
    } finally {
      nested.dispose();
    }
    return 'done';
  }, { signal: wideCall.signal, attempts: 1, attemptMs: 1_000 }).catch(() => {});

  // 3c. Negative deadlineMs clamps to 0.
  const neg = startCall({ deadlineMs: -500, startedAt: fakeNow });
  t.after(() => neg.dispose());
  assert.equal(neg.deadline, fakeNow);
  assert.equal(new CallDeadlineError(neg.signal).deadlineMs, 0);
  assert.equal(listenerRemoves, 0);
});

test('R9 C3-P1-2: Codex Desktop honors monotonic throwIfStopped at entry/connect/data and runs beforeWrite before connecting on mutating sends', async t => {
  let fakeNow = 20_000;
  t.mock.method(performance, 'now', () => fakeNow);

  // 1. Entry checks with monotonically-expired signal (timer not fired, signal.aborted === false) never connect.
  const pipe = await mockPipe(t, { framed: true });
  const expiredCall = startCall({ deadlineMs: 500, startedAt: fakeNow });
  t.after(() => expiredCall.dispose());
  fakeNow += 600;
  assert.equal(expiredCall.signal.aborted, false, 'signal timer has not fired yet');

  for (const op of [
    listCodexTools(pipe.pipePath, { signal: expiredCall.signal }),
    listCodexChats({ pipePath: pipe.pipePath, contextThreadId: 'ctx-m', signal: expiredCall.signal }),
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-m', threadId: 'dst-m', message: 'hi', catalog: [messageTool], signal: expiredCall.signal }),
  ]) {
    await assert.rejects(op, err => err.code === 'BRIDGE_DEADLINE' && !err.deliveryUnknown);
  }
  assert.equal(pipe.connections.length, 0, 'monotonically-expired call deadline must never open a socket');

  // 2. Non-binding expired inquire attempt at entry maps ATTEMPT_TIMEOUT -> DESKTOP_TIMEOUT (wrote: false, phase: 'connect').
  const wideCall = startCall({ deadlineMs: 60_000, startedAt: fakeNow });
  t.after(() => wideCall.dispose());
  let entryMapped = null;
  await inquire(async attempt => {
    fakeNow += 2_000; // expire 1 s attempt, still inside 60 s call
    try {
      await listCodexTools(pipe.pipePath, { signal: attempt.signal });
    } catch (err) {
      entryMapped = err;
      throw err;
    }
  }, { signal: wideCall.signal, attempts: 1, attemptMs: 1_000 }).catch(() => {});
  assert.equal(entryMapped?.code, 'DESKTOP_TIMEOUT');
  assert.equal(entryMapped?.wrote, false);
  assert.equal(entryMapped?.phase, 'connect');
  assert.equal(pipe.connections.length, 0);

  // 3. Mutating send with < 5 s write reserve fails via beforeWrite BEFORE net.createConnection().
  const shortReserve = startCall({ deadlineMs: 2_000, startedAt: fakeNow });
  t.after(() => shortReserve.dispose());
  await assert.rejects(
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-r', threadId: 'dst-r', message: 'no socket', catalog: [messageTool], signal: shortReserve.signal }),
    err => err.code === 'BRIDGE_DEADLINE' && /write reserve/.test(err.message) && !err.deliveryUnknown,
  );
  assert.equal(pipe.connections.length, 0, 'mutating request failing write reserve must not open a pipe connection');

  // 4. Monotonic expiry at socket.on('connect') and socket.on('data') (read vs mutating receipt).
  let writes = 0;
  const fakeSocket = new EventEmitter();
  fakeSocket.write = () => { writes++; return true; };
  fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
  let nextMockSocket = fakeSocket;
  t.mock.method(net, 'createConnection', () => nextMockSocket);

  // 4a. Connect fires after non-binding attempt deadline expired -> DESKTOP_TIMEOUT (wrote: false), 0 writes.
  let connectErr = null;
  await inquire(async attempt => {
    const req = listCodexTools('\\\\.\\pipe\\r9-connect-expired', { signal: attempt.signal, timeoutMs: 30_000 });
    fakeNow += 1_500;
    fakeSocket.emit('connect');
    try { await req; } catch (err) { connectErr = err; throw err; }
  }, { signal: wideCall.signal, attempts: 1, attemptMs: 1_000 }).catch(() => {});
  assert.equal(connectErr?.code, 'DESKTOP_TIMEOUT');
  assert.equal(connectErr?.wrote, false);
  assert.equal(connectErr?.phase, 'connect');
  assert.equal(writes, 0);

  // 4b. Data arrives for read after call deadline expired -> BRIDGE_DEADLINE (does not resolve stale read).
  const readSocket = new EventEmitter();
  readSocket.write = () => true;
  readSocket.destroy = () => { readSocket.destroyed = true; };
  nextMockSocket = readSocket;
  const readCall = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
  t.after(() => readCall.dispose());
  const readPending = listCodexTools('\\\\.\\pipe\\r9-data-expired', { signal: readCall.signal, timeoutMs: 30_000 });
  readSocket.emit('connect');
  fakeNow += 11_000;
  readSocket.emit('data', encodeFrame({ jsonrpc: '2.0', id: 1, result: { tools: [messageTool] } }));
  await assert.rejects(readPending, err => err.code === 'BRIDGE_DEADLINE');

  // 4c. Data arrives for mutating send after call deadline expired -> confirmed write receipt is preserved!
  const writeSocket = new EventEmitter();
  writeSocket.write = () => true;
  writeSocket.destroy = () => { writeSocket.destroyed = true; };
  nextMockSocket = writeSocket;
  const writeCall = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
  t.after(() => writeCall.dispose());
  const writePending = sendToCodex({
    pipePath: '\\\\.\\pipe\\r9-write-receipt',
    contextThreadId: 'ctx-w',
    threadId: 'dst-w',
    message: 'written',
    catalog: [messageTool],
    signal: writeCall.signal,
    timeoutMs: 30_000,
  });
  writeSocket.emit('connect');
  fakeNow += 11_000;
  writeSocket.emit('data', encodeFrame({ jsonrpc: '2.0', id: 1, result: { success: true, contentItems: [] } }));
  const receipt = await writePending;
  assert.equal(receipt.success, true);
});

test('R9 C3-P2-2: access_denied evicts cached catalog and breaks context loop; protocol_incompatible decrements report.compatible and breaks loop', async t => {
  // 1. protocol_incompatible on list_threads after compatible tools/list breaks context loop, evicts cache, and decrements report.compatible to 0.
  const calls = [];
  const { stateDir } = await nativeFixture(t);
  const config = { stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      const method = message.params?.tool ?? message.method;
      calls.push(method);
      if (method === 'tools/list') {
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        // Malformed tool result -> protocol_incompatible (without rpcCode -32601)
        answer(socket, message.id, { unexpected: true });
      }
    },
  });
  publishCodexHost({ stateDir, pipePath: pipe.pipePath, threadId: 'ctx-1' });
  publishCodexHost({ stateDir, pipePath: pipe.pipePath, threadId: 'ctx-2' });

  const doc = await codexProvider.doctor({}, config);
  const toolsCheck = doc.checks.find(c => c.name === 'codex_tools');
  assert.notEqual(toolsCheck.status, 'pass', 'protocol_incompatible in list_threads must decrement report.compatible back to 0');
  assert.equal(toolsCheck.reason, 'protocol_incompatible');
  assert.deepEqual(calls, ['tools/list', 'list_threads'], 'protocol_incompatible must break context loop without probing ctx-2');

  // 2. access_denied on list_threads evicts cached catalog and breaks context loop.
  const deniedCalls = [];
  const deniedFixture = await nativeFixture(t);
  const deniedConfig = { stateDir: deniedFixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  let denyReads = false;
  const deniedPipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      const method = message.params?.tool ?? message.method;
      deniedCalls.push(method);
      if (method === 'tools/list') {
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 't1', kind: 'codex' }] }) }] });
      }
    },
  });
  publishCodexHost({ stateDir: deniedFixture.stateDir, pipePath: deniedPipe.pipePath, threadId: 'ctx-a' });
  publishCodexHost({ stateDir: deniedFixture.stateDir, pipePath: deniedPipe.pipePath, threadId: 'ctx-b' });
  // Prime the catalog cache via a successful list.
  await codexProvider.list({}, {}, deniedConfig);
  assert.deepEqual(deniedCalls, ['tools/list', 'list_threads']);

  // Now simulate EACCES on connect for list_threads (2 contexts registered on the same pipe).
  let connectCount = 0;
  const realCreate = net.createConnection;
  t.mock.method(net, 'createConnection', (...args) => {
    if (denyReads) {
      connectCount++;
      const sock = new EventEmitter();
      sock.destroy = () => {};
      queueMicrotask(() => sock.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
      return sock;
    }
    return realCreate(...args);
  });
  denyReads = true;
  await assert.rejects(codexProvider.list({}, {}, deniedConfig), err => err.reason === 'access_denied');
  assert.equal(connectCount, 1, 'access_denied must break context loop after first context');

  // After EACCES evicted the cached catalog, restoring access must call tools/list again.
  denyReads = false;
  deniedCalls.length = 0;
  await codexProvider.list({}, {}, deniedConfig);
  assert.deepEqual(deniedCalls, ['tools/list', 'list_threads'], 'access_denied must evict cached catalog');
});

test('R9 C3-P2-3: Codex Desktop caller path in list() retries pre-write connect timeouts and enforces budgetMs + outer deadline', async t => {
  const { stateDir } = await nativeFixture(t);
  const config = {
    stateDir,
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    desktop: { connectMs: 40, catalogMs: 500, listMs: 500, budgetMs: 2_000 },
  };
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'caller-chat', kind: 'codex', title: 'Retried OK' }] }) }],
        });
      }
    },
  });
  const who = { kind: 'codex', transport: 'desktop', pipePath: pipe.pipePath, threadId: 'ctx-caller' };

  // 1. Pre-write connect timeout on attempt 1 of tools/list retries and succeeds on attempt 2.
  const realCreate = net.createConnection;
  let attempts = 0;
  t.mock.method(net, 'createConnection', (...args) => {
    attempts++;
    if (attempts === 1) {
      // Never emits 'connect' -> triggers pre-write DESKTOP_TIMEOUT (wrote: false).
      const stalled = new EventEmitter();
      stalled.destroy = () => { stalled.destroyed = true; };
      return stalled;
    }
    return realCreate(...args);
  });
  const listed = await codexProvider.list({}, { who }, config);
  assert.deepEqual(listed.conversations.map(c => c.id), ['caller-chat']);
  assert.equal(attempts, 3, '1 failed connect + 1 succeeded tools/list + 1 list_threads');

  // 2. Outer call deadline tighter than budgetMs aborts with BRIDGE_DEADLINE.
  t.mock.restoreAll();
  const slowPipe = await mockPipe(t, { framed: true, onMessage() {} });
  const slowWho = { kind: 'codex', transport: 'desktop', pipePath: slowPipe.pipePath, threadId: 'ctx-slow' };
  const call = startCall({ deadlineMs: 70 });
  t.after(() => call.dispose());
  await assert.rejects(
    codexProvider.list({}, { who: slowWho, signal: call.signal }, {
      stateDir,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      desktop: { connectMs: 4_000, catalogMs: 5_000, listMs: 5_000, budgetMs: 10_000 },
    }),
    err => err.code === 'BRIDGE_DEADLINE',
  );

  // 3. budgetMs bounds tools/list + list_threads together (if tools/list spends budgetMs, list_threads fails route_unverified without starting).
  let fakeNow = 50_000;
  t.mock.method(performance, 'now', () => fakeNow);
  const budgetCalls = [];
  const budgetPipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      budgetCalls.push(message.params?.tool ?? message.method);
      if (message.method === 'tools/list') {
        fakeNow += 600; // exhaust 500 ms budgetMs
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      }
    },
  });
  const budgetWho = { kind: 'codex', transport: 'desktop', pipePath: budgetPipe.pipePath, threadId: 'ctx-budget' };
  await assert.rejects(
    codexProvider.list({}, { who: budgetWho }, {
      stateDir,
      env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
      desktop: { connectMs: 200, catalogMs: 1_000, listMs: 1_000, budgetMs: 500 },
    }),
    err => err.reason === 'route_unverified',
  );
  assert.deepEqual(budgetCalls, ['tools/list'], 'exhausted budgetMs must prevent starting list_threads');
});

test('R9 C3-P2-5: publishCodexHost computes writeNow and re-checks freshness under the state lock', async t => {
  const { stateDir } = await nativeFixture(t);
  const pipe = await mockPipe(t, { framed: true });
  let wallNow = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => wallNow);

  // 1. Freshness re-checked inside persist(prior) under lock: concurrent writer refreshes while second caller waits for lock -> second caller skips without rewriting.
  let releaseLock;
  const lockHeld = new Promise(resolve => { releaseLock = resolve; });
  let lockAcquired;
  const acquired = new Promise(resolve => { lockAcquired = resolve; });
  const holder = withStateLockAsync(stateDir, async () => {
    lockAcquired();
    await lockHeld;
  });
  await acquired;

  const ac1 = new AbortController();
  const waiter = publishCodexHost({
    stateDir,
    pipePath: pipe.pipePath,
    threadId: 'ctx-lock-fresh',
    signal: ac1.signal,
    skipIfFreshMs: 5_000,
  });
  // Let waiter finish its pre-lock check (misses because file doesn't exist yet) and block on withStateLockAsync.
  await new Promise(resolve => setTimeout(resolve, 40));
  wallNow += 1_000;
  // Write a fresh record directly before releasing the lock.
  const freshTimestamp = wallNow;
  const freshFile = `${stateDir}/codex-host.json`;
  const fs = await import('node:fs');
  fs.writeFileSync(freshFile, `${JSON.stringify({
    schemaVersion: 1,
    pipePath: pipe.pipePath,
    threadId: 'ctx-lock-fresh',
    pid: process.pid,
    publishedAt: freshTimestamp,
    hosts: [],
  }, null, 2)}\n`);
  wallNow += 200;
  releaseLock();
  await holder;

  const res = await waiter;
  assert.equal(res.skipped, true, 'under-lock freshness re-check must skip rewriting');
  assert.equal(res.record.publishedAt, freshTimestamp);
  assert.equal(getCodexHost({ stateDir }).publishedAt, freshTimestamp, 'existing fresh record must not be overwritten');

  // 2. When persist() DOES write after waiting for the lock, it stamps writeNow (lock-time), not the stale pre-lock timestamp.
  let releaseLock2;
  const lockHeld2 = new Promise(resolve => { releaseLock2 = resolve; });
  let lockAcquired2;
  const acquired2 = new Promise(resolve => { lockAcquired2 = resolve; });
  const holder2 = withStateLockAsync(stateDir, async () => {
    lockAcquired2();
    await lockHeld2;
  });
  await acquired2;

  const ac2 = new AbortController();
  const waiter2 = publishCodexHost({
    stateDir,
    pipePath: pipe.pipePath,
    threadId: 'ctx-lock-stamp',
    signal: ac2.signal,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  wallNow += 3_000;
  const expectedWriteNow = wallNow;
  releaseLock2();
  await holder2;

  const written = await waiter2;
  assert.equal(written.publishedAt, expectedWriteNow, 'publishedAt must reflect lock-time writeNow, not pre-lock now');
  assert.equal(getCodexHost({ stateDir }).publishedAt, expectedWriteNow);
});

test('R10 C3-P1-1: inquire preserves definite transport errors across attempt expiry and Desktop caller list() keeps -32000 as internal_error', async t => {
  // 1. Definite non-timeout/non-abort transport errors survive attempt deadline expiry without turning into AttemptTimeoutError or inconclusive.
  let clock = 10_000;
  t.mock.method(performance, 'now', () => clock);
  const definiteCases = [
    Object.assign(new Error('handler stalled'), { reason: 'internal_error', code: -32000, rpcCode: -32000, wrote: true }),
    Object.assign(new Error('unsupported protocol'), { reason: 'protocol_incompatible', wrote: true }),
    Object.assign(new Error('gone'), { reason: 'route_unavailable', code: 'ENDPOINT_GONE', wrote: false }),
    Object.assign(new Error('rejected'), { reason: 'request_rejected', rpcCode: -32602, wrote: true }),
  ];
  for (const transportErr of definiteCases) {
    let attempts = 0;
    await assert.rejects(
      inquire(async () => {
        attempts++;
        clock += 5_000; // expire 1 s attempt deadline before rejecting
        throw transportErr;
      }, { attempts: 3, attemptMs: 1_000 }),
      err => {
        assert.equal(err, transportErr);
        assert.equal(err.inconclusive, undefined, `definite ${transportErr.reason} must not be marked inconclusive`);
        return true;
      },
    );
    assert.equal(attempts, 1, `definite ${transportErr.reason} must not retry`);
  }

  // 2. Timeout, route_unverified, AbortError, and transient errors still follow attempt-timeout / retry rules.
  for (const [label, makeErr, expectedAttempts] of [
    ['route_unverified', () => Object.assign(new Error('unverified'), { reason: 'route_unverified', wrote: false }), 3],
    ['DESKTOP_TIMEOUT', () => Object.assign(new Error('timeout'), { reason: 'route_unavailable', code: 'DESKTOP_TIMEOUT', wrote: false }), 3],
    ['transient true', () => Object.assign(new Error('retry me'), { reason: 'route_unavailable', transient: true }), 3],
    ['AbortError', () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR', reason: 'route_unavailable', wrote: false }), 3],
  ]) {
    let attempts = 0;
    await assert.rejects(
      inquire(async () => {
        attempts++;
        clock += 5_000;
        throw makeErr();
      }, { attempts: 3, attemptMs: 1_000 }),
      err => err.inconclusive === true,
      label,
    );
    assert.equal(attempts, expectedAttempts, label);
  }

  // 3. Desktop caller path in codexProvider.list() records -32000 as internal_error (not route_unverified) even when racing attempt expiry.
  const { stateDir } = await nativeFixture(t);
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (...args) => {
    const parsed = parse(...args);
    if (parsed?.error?.code === -32000) clock += 20_000;
    return parsed;
  });
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'stalled handler' } }));
      }
    },
  });
  const who = { kind: 'codex', transport: 'desktop', pipePath: pipe.pipePath, threadId: 'ctx-r10' };
  await assert.rejects(
    codexProvider.list({}, { who }, { stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } }),
    err => err.reason === 'internal_error' && /-32000/.test(err.message),
  );
});

test('R10 C3-P2-1: sendNativeToCodex validates timeoutMs and enforces beforeWrite before calling listCodexTools when catalog is omitted', async t => {
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
      else answer(socket, message.id, { success: true, contentItems: [] });
    },
  });

  // 1. Non-finite timeoutMs throws RangeError before connecting.
  for (const timeoutMs of [Number.NaN, Infinity, -Infinity]) {
    await assert.rejects(
      sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-1', threadId: 'dst-1', message: 'hi', timeoutMs }),
      err => err instanceof RangeError && /finite/i.test(err.message),
    );
  }

  // 2. timeoutMs <= 0 throws preConnectTimeoutError('send_message_to_thread', 0) before connecting.
  for (const timeoutMs of [0, -10]) {
    await assert.rejects(
      sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-1', threadId: 'dst-1', message: 'hi', timeoutMs }),
      err => {
        assert.equal(err.code, 'DESKTOP_TIMEOUT');
        assert.equal(err.rpcMethod, 'send_message_to_thread');
        assert.equal(err.wrote, false);
        assert.equal(err.phase, 'connect');
        assert.equal(err.elapsedMs, 0);
        assert.notEqual(err.deliveryUnknown, true);
        return true;
      },
    );
  }

  // 3. Signal inside WRITE_RESERVE_MS (< 5 s left) fails via beforeWrite BEFORE calling listCodexTools (0 pipe connections).
  const shortCall = startCall({ deadlineMs: 2_000 });
  t.after(() => shortCall.dispose());
  setCallPhase(shortCall.signal, 'dispatch');
  await assert.rejects(
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'ctx-1', threadId: 'dst-1', message: 'hi', signal: shortCall.signal }),
    err => err.code === 'BRIDGE_DEADLINE' && /write reserve/.test(err.message) && !err.deliveryUnknown,
  );
  assert.equal(pipe.connections.length, 0, 'sendNativeToCodex must not connect to listCodexTools when timeoutMs or write reserve fails');
});

test('R10 C3-P2-2 & C3-P2-3: validateHost rejects lone UTF-16 surrogates and publishCodexHost checks signal after getCodexHosts before creating stateDir', async t => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const fixture = await nativeFixture(t);
  const validPipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r10-host-${randomUUID()}`
    : `/tmp/r10-host-${randomUUID()}.sock`;

  // 1. C3-P2-2: Lone UTF-16 surrogates in threadId (all platforms) and pipePath (win32) are rejected.
  for (const badThread of ['ctx-\uD800-high', 'ctx-\uDC00-low']) {
    assert.throws(
      () => publishCodexHost({ stateDir: fixture.stateDir, pipePath: validPipe, threadId: badThread }),
      /real context task ID/,
    );
  }
  if (process.platform === 'win32') {
    for (const badPipe of ['\\\\.\\pipe\\bad-\uD800-pipe', '\\\\.\\pipe\\LOCAL\\bad-\uDC00-pipe']) {
      assert.throws(
        () => publishCodexHost({ stateDir: fixture.stateDir, pipePath: badPipe, threadId: 'ctx-ok' }),
        /local named pipe or absolute Unix socket/,
      );
    }
  }

  // 2. C3-P2-3: Signal aborted while awaiting getCodexHosts in skipIfFreshMs path must NOT create stateDir.
  const freshDir = path.join(fixture.root, 'never-created-state-dir');
  assert.equal(fs.existsSync(freshDir), false);
  const ac = new AbortController();
  const pending = publishCodexHost({
    stateDir: freshDir,
    pipePath: validPipe,
    threadId: 'ctx-abort-after-read',
    signal: ac.signal,
    skipIfFreshMs: 5_000,
  });
  // getCodexHosts returns [] synchronously on ENOENT, then the async IIFE suspends at `await`; abort before it resumes.
  ac.abort();
  await assert.rejects(pending, err => err.name === 'AbortError' || err.code === 'ABORT_ERR');
  assert.equal(fs.existsSync(freshDir), false, 'aborted publishCodexHost must not create stateDir after getCodexHosts');
});

test('R10 C3-P2-5: beforeWrite reports the binding parent deadlineMs and elapsedMs for a clamped nested startCall', t => {
  let fakeNow = 50_000;
  t.mock.method(performance, 'now', () => fakeNow);

  const outer = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
  t.after(() => outer.dispose());
  setCallPhase(outer.signal, 'dispatch');
  fakeNow += 6_000; // 4 s remaining on outer (< 5 s WRITE_RESERVE_MS)

  const inner = startCall({ cancelSignal: outer.signal, deadlineMs: 40_000, startedAt: fakeNow });
  t.after(() => inner.dispose());
  assert.equal(inner.deadline, outer.deadline, 'inner must be clamped to outer deadline');

  assert.throws(
    () => beforeWrite(inner.signal),
    err => {
      assert.ok(err instanceof CallDeadlineError);
      assert.equal(err.code, 'BRIDGE_DEADLINE');
      assert.equal(err.deadlineMs, 10_000, 'must report binding parent deadlineMs (10000), not inner (40000)');
      assert.equal(err.elapsedMs, 6_000, 'must report binding parent elapsedMs (6000), not inner (0)');
      assert.equal(err.phase, 'dispatch');
      assert.match(err.message, /ran out of time before the message was written/);
      return true;
    },
  );
});

test('R12: Codex Desktop avoids binding-deadline timer truncation races, ceils local delays, and lets BRIDGE_DEADLINE win on expiry', async t => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  // 1. Exact reproduction of Windows Node 20 CI race: binding startCall + fractional inquire timeoutMs
  //    arms neither connectTimer nor replyTimer in desktop.mjs, so BRIDGE_DEADLINE always wins.
  await t.test('binding signal skips competing connectTimer and replyTimer under fractional elapsed time', async sub => {
    const keepAlive = realSetTimeout(() => {}, 5_000);
    try {
      let fakeNow = 1000.0;
      sub.mock.method(performance, 'now', () => fakeNow);

      const call = startCall({ deadlineMs: 80, startedAt: fakeNow });
      sub.after(() => call.dispose());
      setCallPhase(call.signal, 'route');

      const fakeSocket = new EventEmitter();
      fakeSocket.write = () => true;
      fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
      sub.mock.method(net, 'createConnection', () => fakeSocket);

      const desktopTimers = [];
      let captureDesktopTimers = false;
      sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
        if (captureDesktopTimers) desktopTimers.push({ fn, delay });
        return realSetTimeout(fn, delay, ...rest);
      });

      fakeNow = 1000.7; // inquire sees rem = 79.3 ms
      await assert.rejects(
        inquire(async attempt => {
          captureDesktopTimers = true;
          const req = listCodexTools('\\\\.\\pipe\\r12-binding-race', {
            signal: attempt.signal,
            timeoutMs: attempt.timeoutMs,
            connectTimeoutMs: 4_000,
          });
          assert.equal(desktopTimers.length, 0, 'binding signal must not arm a competing connectTimer');
          fakeNow = 1001.3; // 0.6 ms elapsed (previously rounded up to 1 ms and truncated replyTimer to 78 ms)
          fakeSocket.emit('connect');
          assert.equal(desktopTimers.length, 0, 'binding signal must not arm a competing replyTimer');
          captureDesktopTimers = false;
          return req;
        }, { signal: call.signal, attempts: 3, attemptMs: 5_000, until: deadlineOf(call.signal) }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
      );
    } finally {
      realClearTimeout(keepAlive);
    }
  });

  // 2. Non-binding timeoutMs / connectTimeoutMs ceils fractional delays and preserves DESKTOP_TIMEOUT;
  //    if signal expires monotonically before a local timer callback runs, BRIDGE_DEADLINE wins;
  //    if a non-binding attempt signal expires before a local timer callback runs, ATTEMPT_TIMEOUT maps cleanly without recursion.
  await t.test('local timers ceil fractional delays and onTimeout checks signal expiry without recursion', async sub => {
    let fakeNow = 20_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    const captured = [];
    let capture = false;
    sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (capture) {
        const handle = { cancelled: false, fn, delay };
        captured.push(handle);
        return handle;
      }
      return realSetTimeout(fn, delay, ...rest);
    });
    sub.mock.method(globalThis, 'clearTimeout', handle => {
      if (handle && typeof handle === 'object' && 'cancelled' in handle) {
        handle.cancelled = true;
        return;
      }
      return realClearTimeout(handle);
    });

    const makeFakeSocket = () => {
      const sock = new EventEmitter();
      sock.write = () => true;
      sock.destroy = () => { sock.destroyed = true; };
      return sock;
    };
    let nextSock;
    sub.mock.method(net, 'createConnection', () => nextSock);

    // 2a. Non-binding signal: fractional connectTimeoutMs (25.2 -> 26) and replyRem (79.7 -> 80) are ceiled.
    const wideCall = startCall({ deadlineMs: 30_000, startedAt: fakeNow });
    sub.after(() => wideCall.dispose());
    nextSock = makeFakeSocket();
    captured.length = 0;
    capture = true;
    const req1 = listCodexTools('\\\\.\\pipe\\r12-ceil', {
      signal: wideCall.signal,
      timeoutMs: 80.3,
      connectTimeoutMs: 25.2,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, 26, 'connectTimer must ceil fractional connectTimeoutMs');
    fakeNow += 0.6; // elapsedExact = 0.6, replyRem = 79.7
    nextSock.emit('connect');
    assert.equal(captured[0].cancelled, true);
    assert.equal(captured.length, 2);
    assert.equal(captured[1].delay, 80, 'replyTimer must ceil exact remaining replyRem (not round elapsed up and truncate)');
    capture = false;
    captured[1].fn();
    await assert.rejects(req1, err => err.code === 'DESKTOP_TIMEOUT' && err.wrote === true && err.phase === 'reply');

    // 2b. Monotonically expired BRIDGE_DEADLINE wins when a tighter local connectTimer callback fires late.
    const tightCall = startCall({ deadlineMs: 50, startedAt: fakeNow });
    sub.after(() => tightCall.dispose());
    setCallPhase(tightCall.signal, 'route');
    nextSock = makeFakeSocket();
    captured.length = 0;
    capture = true;
    const req2 = listCodexTools('\\\\.\\pipe\\r12-late-connect', {
      signal: tightCall.signal,
      timeoutMs: 5_000,
      connectTimeoutMs: 30,
    });
    capture = false;
    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, 30);
    fakeNow += 60; // pass tightCall 50 ms deadline before its timer runs
    captured[0].fn();
    await assert.rejects(
      req2,
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.phase === 'route',
    );

    // 2c. Non-binding expired inquire attempt on local connectTimer callback maps to DESKTOP_TIMEOUT without recursion.
    nextSock = makeFakeSocket();
    let mappedErr = null;
    await inquire(async attempt => {
      captured.length = 0;
      capture = true;
      const req3 = listCodexTools('\\\\.\\pipe\\r12-attempt-norecurse', {
        signal: attempt.signal,
        timeoutMs: 1_000,
        connectTimeoutMs: 200,
      });
      capture = false;
      assert.equal(captured.length, 1);
      fakeNow += 1_500; // pass 1 s non-binding attempt deadline, still inside 30 s wideCall
      captured[0].fn();
      try {
        await req3;
      } catch (err) {
        mappedErr = err;
        throw err;
      }
    }, { signal: wideCall.signal, attempts: 1, attemptMs: 1_000 }).catch(() => {});
    assert.equal(mappedErr?.code, 'DESKTOP_TIMEOUT');
    assert.equal(mappedErr?.wrote, false);
    assert.equal(mappedErr?.phase, 'connect');
  });

  // 3. Real-clock repeated check of the silent tools/list binding deadline path.
  await t.test('real-clock binding call deadline against silent tools/list pipe consistently throws BRIDGE_DEADLINE', async sub => {
    const { config } = await desktopProbe(sub, method => method === 'tools/list');
    for (let i = 0; i < 5; i++) {
      const shortCall = startCall({ deadlineMs: 40 });
      sub.after(() => shortCall.dispose());
      setCallPhase(shortCall.signal, 'route');
      await assert.rejects(
        codexProvider.list({}, { signal: shortCall.signal }, {
          ...config,
          desktop: { connectMs: 4_000, catalogMs: 5_000, listMs: 5_000, budgetMs: 10_000 },
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
        `iteration ${i + 1}`,
      );
    }
  });
});

test('R13 C3-P2-1: selectDesktopHost and desktopRoute never mask expired BRIDGE_DEADLINE or cancellation as route_unverified', async t => {
  const listTool = { name: 'list_threads', namespace: 'codex_app' };

  function onLocalSocketPresence(sub, pipePath, callback) {
    let fired = false;
    if (process.platform === 'win32') {
      const realOpendir = fs.opendirSync;
      sub.mock.method(fs, 'opendirSync', (...args) => {
        const dir = realOpendir.apply(fs, args);
        if (!fired && String(args[0]) === '\\\\.\\pipe\\') {
          fired = true;
          callback();
        }
        return dir;
      });
    } else {
      const target = canonicalLocalSocket(pipePath) ?? pipePath;
      const realLstat = fs.lstatSync;
      sub.mock.method(fs, 'lstatSync', (...args) => {
        try {
          return realLstat.apply(fs, args);
        } finally {
          if (!fired && String(args[0]) === target) {
            fired = true;
            callback();
          }
        }
      });
    }
  }

  function hookToolsCatalogParse(sub, getOnCheck) {
    const realParse = JSON.parse;
    return sub.mock.method(JSON, 'parse', (...args) => {
      const parsed = realParse(...args);
      const tools = parsed?.result?.tools;
      if (Array.isArray(tools) && !tools._r14Hooked) {
        const origSome = tools.some.bind(tools);
        Object.defineProperty(tools, '_r14Hooked', { value: true });
        tools.some = function (...someArgs) {
          getOnCheck()?.();
          return origSome(...someArgs);
        };
      }
      return parsed;
    });
  }

  async function runDiagDeliver({ config, signal, targetId = 'target', onCommit }) {
    let trace;
    const error = await runWithDiagContext(
      { stateDir: config.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'send', app: 'codex' },
      async () => {
        trace = currentTraceId();
        return codexProvider.deliver({
          config,
          signal,
          target: { transport: 'desktop' },
          route: { from: { kind: 'opencode', id: 'sender' }, to: { id: targetId } },
          who: { kind: 'opencode' },
          messageId: randomUUID(),
          message: 'fixture',
          commit: fn => {
            onCommit?.();
            return fn();
          },
        });
      },
    ).then(() => null, err => err);
    const events = readDiagnosticEvents({ stateDir: config.stateDir, trace, limit: 50 });
    const diagEvent = events.find(e => e.counts && typeof e.counts.unchecked === 'number');
    return { error, diagEvent };
  }

  // 1. Outer pipe loop (:490): signal expires right after localSocketPresence -> BRIDGE_DEADLINE before unchecked increment (0 pipe calls).
  await t.test('outer pipe loop checks throwIfStopped before deadline unchecked check', async sub => {
    let fakeNow = 10_000;
    sub.mock.method(performance, 'now', () => fakeNow);
    const { calls, config, pipePath } = await desktopProbe(sub, () => false);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    sub.after(() => call.dispose());

    let presenceChecks = 0;
    let commitCalled = false;
    onLocalSocketPresence(sub, pipePath, () => {
      presenceChecks++;
      fakeNow = call.deadline + 500;
    });

    const { error, diagEvent } = await runDiagDeliver({
      config,
      signal: call.signal,
      onCommit: () => { commitCalled = true; },
    });
    assert.ok(error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline' && error.phase === 'route',
      `expected BRIDGE_DEADLINE during route; saw ${error}`);
    assert.equal(presenceChecks, 1, 'expiry hook must fire inside selectDesktopHost localSocketPresence');
    assert.deepEqual(calls, [], 'must not connect to pipe after BRIDGE_DEADLINE expires before outer loop');
    assert.equal(commitCalled, false);
    assert.equal(diagEvent?.counts?.live, 1);
    assert.equal(diagEvent?.counts?.unchecked, 0, 'outer loop throwIfStopped must run before report.unchecked increments');
  });

  // 2. Warm-cache + accepted fast path (:540): signal expires after catalog compatibility check and before fast-path return.
  //    Restoring fakeNow on the next microtask proves :540 itself (not desktopRoute :757) threw BRIDGE_DEADLINE.
  await t.test('warm-cache accepted fast path checks throwIfStopped before returning host', async sub => {
    const aliveNow = 20_000;
    const expiredNow = 35_000;
    let fakeNow = aliveNow;
    sub.mock.method(performance, 'now', () => fakeNow);
    const { calls, config } = await desktopProbe(sub, () => false);

    let onCatalogCheck = null;
    const parseMock = hookToolsCatalogParse(sub, () => onCatalogCheck);
    await codexProvider.list({}, {}, config);
    parseMock.mock.restore();
    assert.deepEqual(calls, ['tools/list', 'list_threads']);
    calls.length = 0;

    const call = startCall({ deadlineMs: 10_000, startedAt: aliveNow });
    sub.after(() => call.dispose());
    let catalogChecks = 0;
    let commitCalled = false;
    onCatalogCheck = () => {
      catalogChecks++;
      fakeNow = expiredNow;
      queueMicrotask(() => { fakeNow = aliveNow; });
    };

    const { error, diagEvent } = await runDiagDeliver({
      config,
      signal: call.signal,
      onCommit: () => { commitCalled = true; },
    });
    assert.ok(error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline' && error.phase === 'route',
      `expected BRIDGE_DEADLINE from fast path :540; saw ${error}`);
    assert.equal(catalogChecks, 1);
    assert.deepEqual(calls, [], 'expired signal on warm-cache fast path must not send or probe');
    assert.equal(commitCalled, false);
    assert.equal(diagEvent?.counts?.cache_hit, true);
    assert.equal(diagEvent?.counts?.unchecked, 0);
  });

  // 3. Inner context loop (:551): 2 live pipes bypass the single-pipe fast path; signal expires right before context loop.
  await t.test('inner context loop checks throwIfStopped before deadline unchecked check', async sub => {
    let fakeNow = 25_000;
    sub.mock.method(performance, 'now', () => fakeNow);
    const { stateDir } = await nativeFixture(sub);
    const config = { stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
    const calls = [];
    const makePipe = async id => mockPipe(sub, {
      framed: true,
      onMessage(message, socket) {
        const method = message.params?.tool ?? message.method;
        calls.push(`${id}:${method}`);
        if (method === 'tools/list') {
          answer(socket, message.id, { tools: [messageTool, listTool] });
        } else {
          answer(socket, message.id, {
            success: true,
            contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: `other-${id}`, kind: 'codex' }] }) }],
          });
        }
      },
    });
    const pipe1 = await makePipe('p1');
    const pipe2 = await makePipe('p2');
    publishCodexHost({ stateDir, pipePath: pipe2.pipePath, threadId: 'ctx-2' });
    publishCodexHost({ stateDir, pipePath: pipe1.pipePath, threadId: 'ctx-1' });

    let onCatalogCheck = null;
    const parseMock = hookToolsCatalogParse(sub, () => onCatalogCheck);
    await codexProvider.list({}, {}, config);
    parseMock.mock.restore();
    assert.equal(calls.length, 4);
    calls.length = 0;

    const call = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
    sub.after(() => call.dispose());
    let catalogChecks = 0;
    let commitCalled = false;
    onCatalogCheck = () => {
      catalogChecks++;
      fakeNow = call.deadline + 500;
    };

    const { error, diagEvent } = await runDiagDeliver({
      config,
      signal: call.signal,
      onCommit: () => { commitCalled = true; },
    });
    assert.ok(error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline' && error.phase === 'route',
      `expected BRIDGE_DEADLINE from inner loop :551; saw ${error}`);
    assert.equal(catalogChecks, 1, 'must throw in first pipe inner loop before visiting second pipe');
    assert.deepEqual(calls, [], 'must not call list_threads after BRIDGE_DEADLINE expires before inner loop');
    assert.equal(commitCalled, false);
    assert.equal(diagEvent?.counts?.live, 2);
    assert.equal(diagEvent?.counts?.cache_hit, true);
    assert.equal(diagEvent?.counts?.unchecked, 0, 'inner loop throwIfStopped must run before report.unchecked increments');
  });

  // 4. desktopRoute (:757): signal expires after selectDesktopHost returns { report } for a gone endpoint -> BRIDGE_DEADLINE (never route_unavailable).
  await t.test('desktopRoute checks throwIfStopped after selectDesktopHost returns with no live pipes', async sub => {
    const fixture = await nativeFixture(sub);
    const pipe = await mockPipe(sub, { framed: true, onMessage() {} });
    const gonePipePath = pipe.pipePath;
    await pipe.close();
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: gonePipePath, threadId: 'gone-ctx' });

    let fakeNow = 30_000;
    sub.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 1_000, startedAt: fakeNow });
    sub.after(() => call.dispose());

    let presenceChecks = 0;
    let expiredAfterSelect = false;
    let commitCalled = false;
    onLocalSocketPresence(sub, gonePipePath, () => {
      presenceChecks++;
      // Expire on the next microtask: selectDesktopHost finishes synchronously while fakeNow < deadline
      // and returns { report }, then desktopRoute resumes right at :757 with fakeNow >= deadline.
      queueMicrotask(() => {
        expiredAfterSelect = true;
        fakeNow = call.deadline + 500;
      });
    });

    const config = { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
    const { error, diagEvent } = await runDiagDeliver({
      config,
      signal: call.signal,
      onCommit: () => { commitCalled = true; },
    });
    assert.ok(error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline' && error.phase === 'route',
      `expected BRIDGE_DEADLINE from desktopRoute :757; saw ${error}`);
    assert.equal(presenceChecks, 1);
    assert.equal(expiredAfterSelect, true);
    assert.equal(commitCalled, false);
    assert.equal(diagEvent?.counts?.live, 0);
    assert.equal(diagEvent?.counts?.gone, 1);
  });

  // 5. Explicit cancellation before inner context loop stays ABORT_ERR (never masked as route_unverified).
  await t.test('cancelled signal before list_threads stays ABORT_ERR', async sub => {
    const ac = new AbortController();
    const { calls, config } = await desktopProbe(sub, () => false);
    let aborted = false;
    hookToolsCatalogParse(sub, () => () => {
      if (!aborted) {
        aborted = true;
        ac.abort();
      }
    });
    let commitCalled = false;
    const { error } = await runDiagDeliver({
      config,
      signal: ac.signal,
      onCommit: () => { commitCalled = true; },
    });
    assert.ok(error && (error.code === 'ABORT_ERR' || error.name === 'AbortError'), `expected AbortError; saw ${error}`);
    assert.deepEqual(calls, ['tools/list']);
    assert.equal(commitCalled, false);
  });
});

test('R14 C3-P1: 0 < remainingMs(signal) < 1 propagates BRIDGE_DEADLINE across codexProvider.deliver(), list(), and doctor()', async t => {
  // 1. codexProvider.deliver(): selectDesktopHost -> failed() rethrows BRIDGE_DEADLINE when 0 < remainingMs < 1.
  await t.test('deliver() propagates BRIDGE_DEADLINE from selectDesktopHost failed()', async sub => {
    let fakeNow = 10_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);
    const { calls, send } = await desktopProbe(sub, () => false);
    const call = startCall({ deadlineMs: 1_000, startedAt: fakeNow });
    sub.after(() => call.dispose());

    fakeNow = 10_999.5; // 0 < remainingMs(signal) = 0.5 < 1; throwIfStopped(signal) still passes!
    assert.equal(remainingMs(call.signal), 0.5);
    assert.doesNotThrow(() => throwIfStopped(call.signal));

    await assert.rejects(
      send(call.signal),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    assert.deepEqual(calls, [], 'inquire must reject with BRIDGE_DEADLINE before connecting');
  });

  // 2. codexProvider.list() desktop rejection: desktop hits 0 < rem < 1 on list_threads while terminal rejected with DaemonUnavailableError.
  await t.test('list() propagates BRIDGE_DEADLINE when desktop rejects at 0 < remainingMs < 1', async sub => {
    let fakeNow = 20_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');

    const { calls, config, pipePath } = await desktopProbe(sub, (method, message, socket) => {
      if (method === 'tools/list') {
        fakeNow = 29_999.5; // 0.5 ms left when list_threads inquire() starts
        answer(socket, message.id, { tools: [messageTool, { name: 'list_threads', namespace: 'codex_app' }] });
        return true;
      }
      return false;
    });
    const who = { kind: 'codex', transport: 'desktop', pipePath, threadId: 'context' };
    await assert.rejects(
      codexProvider.list({}, { who, signal: call.signal }, config),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    assert.equal(remainingMs(call.signal), 0.5);
    assert.deepEqual(calls, ['tools/list'], 'list_threads must throw BRIDGE_DEADLINE before connecting');
  });

  // 3. codexProvider.list() terminal rejection: desktop fulfills while terminal retries into 0 < rem < 1 and rejects with BRIDGE_DEADLINE.
  await t.test('list() propagates BRIDGE_DEADLINE when terminal rejects at 0 < remainingMs < 1 after desktop succeeds', async sub => {
    let fakeNow = 30_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 10_000, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');

    const { calls, config } = await desktopProbe(sub, (method, message, socket) => {
      if (method === 'list_threads') {
        fakeNow = 39_999.5; // 0.5 ms left: desktop still fulfills (< 40_000), terminal attempt 2 throws BRIDGE_DEADLINE!
        answer(socket, message.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 'target', kind: 'codex' }] }) }],
        });
        return true;
      }
      return false;
    });
    await assert.rejects(
      codexProvider.list({}, { signal: call.signal }, {
        ...config,
        daemon: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 2000)'], timeoutMs: 120 },
      }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    assert.equal(remainingMs(call.signal), 0.5);
    assert.deepEqual(calls, ['tools/list', 'list_threads'], 'desktop must have fulfilled before terminal rejected with BRIDGE_DEADLINE');
  });

  // 4. codexProvider.doctor(): both desktop live-pipe path and daemon-only (0 live pipes) path propagate BRIDGE_DEADLINE when 0 < rem < 1.
  await t.test('doctor() propagates BRIDGE_DEADLINE from desktop and from daemon at 0 < remainingMs < 1', async sub => {
    let fakeNow = 40_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    // 4a. Live Desktop pipe: selectDesktopHost rejects Promise.all with CallDeadlineError.
    const { calls, config } = await desktopProbe(sub, () => false);
    const callA = startCall({ deadlineMs: 1_000, startedAt: fakeNow });
    sub.after(() => callA.dispose());
    fakeNow = 40_999.5;
    assert.equal(remainingMs(callA.signal), 0.5);
    await assert.rejects(
      codexProvider.doctor({ signal: callA.signal }, config, { signal: callA.signal }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
    assert.deepEqual(calls, []);

    // 4b. Empty registry (0 live pipes): selectDesktopHost returns { report }, daemonInquiry catches CallDeadlineError into daemon.error -> doctor() rethrows it.
    fakeNow = 50_000.0;
    const emptyFixture = await nativeFixture(sub);
    const callB = startCall({ deadlineMs: 1_000, startedAt: fakeNow });
    sub.after(() => callB.dispose());
    fakeNow = 50_999.5;
    assert.equal(remainingMs(callB.signal), 0.5);
    assert.doesNotThrow(() => throwIfStopped(callB.signal));
    await assert.rejects(
      codexProvider.doctor({ signal: callB.signal }, { stateDir: emptyFixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } }, { signal: callB.signal }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
  });
});

test('R13 C3-P2-2: listNativeCodexChats and sendNativeToCodex omit double Math.round truncation and preserve binding deadline and write reserve', async t => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const listTool = { name: 'list_threads', namespace: 'codex_app' };

  function makeFramedMockSocket(onFrame) {
    const sock = new EventEmitter();
    sock.write = buf => {
      const len = buf.readUInt32LE(0);
      const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      onFrame(req, sock);
      return true;
    };
    sock.destroy = () => { sock.destroyed = true; };
    return sock;
  }

  // 1. listCodexChats without catalog: fractional elapsed during tools/list must not truncate callTimeoutMs below binding signal remainingMs.
  await t.test('listCodexChats without catalog skips competing timers under binding signal with fractional elapsed time', async sub => {
    const keepAlive = realSetTimeout(() => {}, 5_000);
    try {
      let fakeNow = 50_000.0;
      sub.mock.method(performance, 'now', () => fakeNow);
      const call = startCall({ deadlineMs: 80.3, startedAt: fakeNow });
      sub.after(() => call.dispose());
      setCallPhase(call.signal, 'route');

      const capturedTimers = [];
      let capture = false;
      sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
        if (capture) capturedTimers.push({ fn, delay });
        return realSetTimeout(fn, delay, ...rest);
      });

      let connIndex = 0;
      let secondSock = null;
      sub.mock.method(net, 'createConnection', () => {
        connIndex++;
        if (connIndex === 1) {
          const sock = makeFramedMockSocket((req, s) => {
            fakeNow += 0.6; // 0.6 ms fractional elapsed -> rem = 79.7 ms (previously rounded to 79 ms < 79.7 ms)
            s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { tools: [messageTool, listTool] } }));
          });
          queueMicrotask(() => sock.emit('connect'));
          return sock;
        }
        capture = true;
        secondSock = makeFramedMockSocket(() => {
          // Leave list_threads silent so only binding deadline can fire.
        });
        queueMicrotask(() => {
          fakeNow += 0.3;
          secondSock.emit('connect');
          capture = false;
        });
        return secondSock;
      });

      await assert.rejects(
        listCodexChats({
          pipePath: '\\\\.\\pipe\\r13-list-nocatalog-binding',
          contextThreadId: 'ctx-1',
          signal: call.signal,
          timeoutMs: 80.3,
          connectTimeoutMs: 4_000,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
      );
      assert.equal(connIndex, 2);
      assert.equal(capturedTimers.length, 0, `list_threads with omitted catalog must not arm competing timers; saw ${JSON.stringify(capturedTimers)}`);
    } finally {
      realClearTimeout(keepAlive);
    }
  });

  // 2. listCodexChats without catalog: sub-ms remaining (0.4 ms) is NOT prematurely treated as timeout; rem <= 0 reports Math.round(elapsedExact).
  await t.test('listCodexChats without catalog checks rem <= 0 on exact elapsed time', async sub => {
    let fakeNow = 60_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    let onConnectFactory;
    sub.mock.method(net, 'createConnection', () => onConnectFactory());

    // 2a. 99.6 ms elapsed out of 100 ms -> rem = 0.4 ms > 0 -> must still proceed to list_threads and succeed.
    let connCount = 0;
    onConnectFactory = () => {
      connCount++;
      const sock = makeFramedMockSocket((req, s) => {
        if (req.method === 'tools/list') {
          fakeNow += 99.6;
          s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { tools: [messageTool, listTool] } }));
        } else {
          s.emit('data', encodeFrame({
            jsonrpc: '2.0',
            id: req.id,
            result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: 't-ok', kind: 'codex' }] }) }] },
          }));
        }
      });
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    };
    const rows = await listCodexChats({
      pipePath: '\\\\.\\pipe\\r13-list-subms',
      contextThreadId: 'ctx-1',
      timeoutMs: 100,
    });
    assert.equal(connCount, 2);
    assert.deepEqual(rows.map(r => r.thread_id), ['t-ok']);

    // 2b. tools/list arrives at 99.6 ms then event loop ticks 0.8 ms (total 100.4 ms, rem = -0.4 <= 0) -> DESKTOP_TIMEOUT with elapsedMs = 100.
    connCount = 0;
    onConnectFactory = () => {
      connCount++;
      const sock = makeFramedMockSocket((req, s) => {
        fakeNow += 99.6;
        s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { tools: [messageTool, listTool] } }));
        fakeNow += 0.8;
      });
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    };
    await assert.rejects(
      listCodexChats({
        pipePath: '\\\\.\\pipe\\r13-list-exact-expired',
        contextThreadId: 'ctx-1',
        timeoutMs: 100,
      }),
      err => err.code === 'DESKTOP_TIMEOUT' && err.rpcMethod === 'list_threads' && err.elapsedMs === 100 && err.wrote === false,
    );
    assert.equal(connCount, 1);
  });

  // 3. sendToCodex without catalog: preserves exact callTimeoutMs under binding signal AND enforces beforeWrite(signal) after tools/list.
  await t.test('sendToCodex without catalog avoids timer truncation and enforces beforeWrite after tools/list', async sub => {
    let fakeNow = 70_000.0;
    sub.mock.method(performance, 'now', () => fakeNow);

    let onConnectFactory;
    sub.mock.method(net, 'createConnection', () => onConnectFactory());

    // 3a. Binding 6000.3 ms deadline (> 5 s WRITE_RESERVE_MS): 0.6 ms in tools/list -> rem = 5999.7 === remainingMs(signal) -> 0 competing timers!
    const bindCall = startCall({ deadlineMs: 6_000.3, startedAt: fakeNow });
    sub.after(() => bindCall.dispose());
    setCallPhase(bindCall.signal, 'dispatch');
    const captured = [];
    let capture = false;
    sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (capture) captured.push({ fn, delay });
      return realSetTimeout(fn, delay, ...rest);
    });
    let connCount = 0;
    onConnectFactory = () => {
      connCount++;
      if (connCount === 1) {
        const sock = makeFramedMockSocket((req, s) => {
          fakeNow += 0.6;
          s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { tools: [messageTool, listTool] } }));
        });
        queueMicrotask(() => sock.emit('connect'));
        return sock;
      }
      capture = true;
      const sock = makeFramedMockSocket((req, s) => {
        s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { success: true, contentItems: [] } }));
      });
      queueMicrotask(() => {
        fakeNow += 0.2;
        sock.emit('connect');
        capture = false;
      });
      return sock;
    };
    const res = await sendToCodex({
      pipePath: '\\\\.\\pipe\\r13-send-nocatalog-binding',
      contextThreadId: 'ctx-1',
      threadId: 'dst-1',
      message: 'hello',
      signal: bindCall.signal,
      timeoutMs: 6_000.3,
      connectTimeoutMs: 10_000,
    });
    assert.equal(res.success, true);
    assert.equal(connCount, 2);
    assert.equal(captured.length, 0, `send_message_to_thread must not arm competing timers under binding signal; saw ${JSON.stringify(captured)}`);

    // 3b. tools/list consumes enough time to enter WRITE_RESERVE_MS (< 5 s left) AND exhaust timeoutMs: beforeWrite wins with BRIDGE_DEADLINE (0 write connection).
    fakeNow = 80_000.0;
    const reserveCall = startCall({ deadlineMs: 6_000, startedAt: fakeNow });
    sub.after(() => reserveCall.dispose());
    setCallPhase(reserveCall.signal, 'dispatch');
    connCount = 0;
    onConnectFactory = () => {
      connCount++;
      const sock = makeFramedMockSocket((req, s) => {
        fakeNow += 999; // tools/list reply finishes just inside 1000 ms timeout
        s.emit('data', encodeFrame({ jsonrpc: '2.0', id: req.id, result: { tools: [messageTool, listTool] } }));
        fakeNow += 501; // total 1500 ms elapsed -> 4500 ms remaining (< 5000 ms WRITE_RESERVE_MS) and rem <= 0
      });
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    };
    await assert.rejects(
      sendToCodex({
        pipePath: '\\\\.\\pipe\\r13-send-nocatalog-reserve',
        contextThreadId: 'ctx-1',
        threadId: 'dst-1',
        message: 'hello',
        signal: reserveCall.signal,
        timeoutMs: 1_000,
      }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && /write reserve/.test(err.message) && !err.deliveryUnknown,
    );
    assert.equal(connCount, 1, 'beforeWrite after tools/list must reject before connecting for send_message_to_thread');
  });
});

test('R13 C3-P2-4: selectDesktopHost does not double-count report.incompatible when list_threads fails with protocol_incompatible after an incompatible catalog', async t => {
  const fixture = await nativeFixture(t);
  const fs = await import('node:fs');
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });

  // Pipe 1: catalog exposes list_threads (so collect=true proceeds to list_threads) but lacks send_message_to_thread (incompatible).
  // Then list_threads returns RPC -32601 (protocol_incompatible). Must count incompatible === 1, NOT 2!
  const pipe1 = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        answer(socket, message.id, { tools: [{ name: 'list_threads', namespace: 'codex_app' }] });
      } else {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }));
      }
    },
  });
  // Pipe 2: returns -32000 handler stall so desktopFailure includes "Also observed: 1 endpoint lacked compatible local tools."
  const pipe2 = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'stalled' } }));
    },
  });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe1.pipePath, threadId: 'ctx-incompat' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: pipe2.pipePath, threadId: 'ctx-stall' });

  let trace;
  let caught;
  await runWithDiagContext(
    { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn' }, comp: 'service', op: 'list_conversations', app: 'codex' },
    async () => {
      trace = currentTraceId();
      try {
        await codexProvider.list({}, {}, { stateDir: fixture.stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } });
      } catch (err) {
        caught = err;
      }
    },
  );
  assert.ok(caught, 'list must fail when neither pipe succeeds');
  assert.match(caught.message, /Also observed: 1 endpoint lacked compatible local tools\./, `must not double-count incompatible pipe: ${caught.message}`);
  assert.doesNotMatch(caught.message, /2 endpoints lacked compatible local tools/);

  const events = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 });
  const listEvent = events.find(e => e.counts && typeof e.counts.incompatible === 'number');
  assert.ok(listEvent, `expected diag event with counts.incompatible; saw ${JSON.stringify(events)}`);
  assert.equal(listEvent.counts.incompatible, 1, 'report.incompatible must be 1, not 2');
});
