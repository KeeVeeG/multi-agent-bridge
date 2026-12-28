import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { CallDeadlineError, setCallPhase, startCall } from '../lib/call-time.mjs';
import { sendToCodex, listCodexChats } from '../lib/providers/codex/desktop.mjs';
import { MAX_FRAGMENTS } from '../lib/providers/codex/ws-jsonrpc.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';
import { sshFixture } from './ssh-helpers.mjs';

const options = fixture => ({ sshHostAlias: 'codex-test-host', threadId: 'target-thread', messageId: 'one-ssh-message',
  message: 'Report with unicode ✅\nand a newline', spawnImpl: fixture.spawnImpl, timeoutMs: 1000 });
const uncertaintyNotice = 'The message may already have arrived.';

function assertUnknown(error) {
  assert.equal(error.deliveryUnknown, true);
  assert.equal(error.message.split(uncertaintyNotice).length, 2, 'Visible error states uncertainty exactly once');
  return true;
}

test('SSH sends one turn to the loaded selected thread through the public proxy', async () => {
  const fixture = sshFixture();
  const receipt = await sendToCodex(options(fixture));
  assert.deepEqual(receipt, { transport: 'ssh-app-server', turnId: 'accepted-turn', threadId: 'target-thread' });
  assert.equal(fixture.launches[0].command, '/usr/bin/ssh');
  assert.ok(fixture.launches[0].args.includes('-oBatchMode=yes'));
  assert.ok(fixture.launches[0].args.includes('-oStrictHostKeyChecking=yes'));
  assert.ok(fixture.launches[0].args.includes('codex-test-host'));
  const turns = fixture.requests.filter(r => r.method === 'turn/start');
  assert.deepEqual(turns.map(r => r.params), [{ threadId: 'target-thread', clientUserMessageId: 'one-ssh-message', input: [{ type: 'text', text: options(fixture).message }] }]);
  assert.equal(fixture.requests.filter(r => r.method === 'initialize').length, 1);
  assert.equal(fixture.requests.filter(r => r.method === 'initialized').length, 1);
  assert.ok(!fixture.requests.some(r => r.method === 'thread/start' || r.method === 'thread/resume' || r.method === 'tools/call'));
  assert.ok(fixture.children[0].stdin.destroyed);
});

test('ordinary SSH discovery lists idle and active chats and skips unavailable chats', async () => {
  const statuses = { busy: 'active', closed: 'notLoaded', failed: 'systemError', waiting: 'idle' };
  const fixture = sshFixture({ loaded: Object.keys(statuses), statuses });
  const chats = await listCodexChats(options(fixture));
  assert.deepEqual(chats, ['busy', 'waiting'].map(id => ({
    thread_id: id, title: 'Selected SSH chat', status: statuses[id], cwd: '/test/project', host_id: 'ssh:codex-test-host',
  })));
  assert.ok(fixture.requests.every(r => !r.method.startsWith('turn/') && r.method !== 'thread/resume'));
});

for (const [status, text, reason] of [['notLoaded', /not loaded/i, 'target_unavailable'], ['systemError', /system error/i, 'target_unavailable']]) {
  test(`SSH refuses ${status} targets before submitting a turn, with the repair for that status (E09)`, async () => {
    const fixture = sshFixture({ status });
    await assert.rejects(sendToCodex(options(fixture)), error => text.test(error.message) && error.reason === reason);
    assert.ok(!fixture.requests.some(r => r.method.startsWith('turn/')));
  });
}

test('ordinary SSH input lets the server use the active turn without reading its history', async () => {
  const fixture = sshFixture({ status: 'active' });
  const receipt = await sendToCodex(options(fixture));
  assert.equal(receipt.turnId, 'running-turn');
  assert.equal(receipt.threadId, 'target-thread');
  assert.equal(receipt.transport, 'ssh-app-server');
  assert.ok(fixture.requests.every(r => r.method !== 'thread/turns/list' && !r.params?.includeTurns));
  assert.deepEqual(fixture.acceptedTurns.map(({ method, params }) => [method, params]), [['turn/start', {
    threadId: 'target-thread', clientUserMessageId: 'one-ssh-message', input: [{ type: 'text', text: options(fixture).message }],
  }]]);
});

test('SSH sends once to the same thread when its activity changes between the read and submission', async () => {
  for (const [before, after, turnId] of [['active', 'idle', 'accepted-turn'], ['idle', 'active', 'running-turn']]) {
    const statuses = { 'target-thread': before };
    const fixture = sshFixture({ statuses, onTurn() { statuses['target-thread'] = after; } });
    assert.equal((await sendToCodex(options(fixture))).turnId, turnId);
    assert.deepEqual(fixture.requests.filter(r => r.method.startsWith('turn/')).map(r => r.method), ['turn/start']);
    assert.equal(fixture.acceptedTurns[0].params.threadId, 'target-thread');
  }
});

test('SSH never resends active input after a lost or malformed receipt', async () => {
  for (const settings of [{ dropTurn: true }, { malformedTurn: true }]) {
    const fixture = sshFixture({ status: 'active', ...settings });
    await assert.rejects(sendToCodex(options(fixture)), assertUnknown);
    assert.deepEqual(fixture.requests.filter(r => r.method.startsWith('turn/')).map(r => r.method), ['turn/start']);
    assert.ok(!fixture.requests.some(r => r.method === 'thread/queue/add'));
    assert.equal(fixture.launches.length, 1);
  }
});

test('a confirmed Codex review refusal queues the original SSH input once on the same connection', async () => {
  const rpcError = { code: -32603, message: 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Review }' };
  const fixture = sshFixture({ status: 'active', rpcError });
  assert.deepEqual(await sendToCodex(options(fixture)), { transport: 'ssh-app-server', threadId: 'target-thread', queueId: 'queued-input' });
  const [submitted, queued] = fixture.requests.filter(r => r.method === 'turn/start' || r.method === 'thread/queue/add');
  assert.equal(submitted.method, 'turn/start');
  assert.equal(queued.method, 'thread/queue/add');
  assert.deepEqual(queued.params, submitted.params);
  assert.equal(fixture.requests.filter(r => r.method === 'thread/queue/add').length, 1);
  assert.equal(fixture.launches.length, 1);
});

test('SSH marks an unrecognized queue receipt uncertain and never sends the text again', async () => {
  const fixture = sshFixture({ status: 'active', queueResult: {}, rpcError:
    { code: -32603, message: 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }' } });
  await assert.rejects(sendToCodex(options(fixture)), assertUnknown);
  assert.deepEqual(fixture.requests.filter(r => ['turn/start', 'thread/queue/add'].includes(r.method)).map(r => r.method),
    ['turn/start', 'thread/queue/add']);
  assert.equal(fixture.launches.length, 1);
});

test('SSH accepts fragmented JSON frames interleaved with ping frames', async () => {
  const fixture = sshFixture({ fragmented: true });
  assert.equal((await sendToCodex(options(fixture))).turnId, 'accepted-turn');
  assert.deepEqual(fixture.pongs, ['ping', 'ping', 'ping']);
});

test('SSH reassembles split frames with linear copying and stable fragments across pings', async t => {
  const size = 96 * 1024;
  const fixture = sshFixture({ fragmented: true, thread: { preview: 'a'.repeat(size) } });
  const spawnImpl = (...args) => {
    const child = fixture.spawnImpl(...args);
    const write = child.stdout.write.bind(child.stdout);
    child.stdout.write = bytes => {
      write(bytes.subarray(0, 1));
      for (let i = 1; i < bytes.length; i += 257) write(bytes.subarray(i, i + 257));
      return true;
    };
    return child;
  };
  let copied = 0;
  const concat = Buffer.concat;
  t.mock.method(Buffer, 'concat', (...args) => {
    const result = concat(...args);
    copied += result.length;
    return result;
  });
  assert.equal((await sendToCodex({ ...options(fixture), spawnImpl, timeoutMs: 30000 })).turnId, 'accepted-turn');
  assert.ok(copied < size * 8, `concatenated ${copied} bytes`);
});

test('SSH keeps the accepted turn when a close or invalid frame follows in the same read', async t => {
  for (const [name, suffix] of [['close', Buffer.from([0x88, 0])], ['invalid frame', Buffer.from([0xc1, 0])]]) {
    await t.test(name, async () => {
      const fixture = sshFixture({ turnSuffix: suffix });
      assert.equal((await sendToCodex(options(fixture))).turnId, 'accepted-turn');
      assert.equal(fixture.acceptedTurns.length, 1);
      assert.ok(fixture.children[0].stdin.destroyed);
    });
  }
});

test('SSH ignores server requests whose IDs collide with pending client calls', async () => {
  const fixture = sshFixture({ collidingRequests: true });
  assert.equal((await sendToCodex(options(fixture))).turnId, 'accepted-turn');
  assert.equal(fixture.acceptedTurns.length, 1);
});

test('SSH sends to long conversations without reading history or resuming them', async () => {
  const fixture = sshFixture({ historyBytes: 9 * 1024 * 1024 });
  assert.equal((await sendToCodex(options(fixture))).turnId, 'accepted-turn');
  assert.ok(fixture.requests.every(r => r.method !== 'thread/resume' && !r.params?.includeTurns));
  assert.equal(fixture.acceptedTurns.length, 1);
});

test('SSH never reloads a target that unloads between its metadata read and send', async () => {
  const fixture = sshFixture({ unloadAfterRead: true });
  await assert.rejects(sendToCodex(options(fixture)), /thread was not found/);
  assert.equal(fixture.acceptedTurns.length, 0);
  assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 1);
  assert.ok(fixture.requests.every(r => r.method !== 'thread/resume' && r.method !== 'thread/start'));
});

test('SSH rejects a response for another exact thread before submitting any input', async () => {
  const fixture = sshFixture({ thread: { id: 'another-thread' } });
  await assert.rejects(sendToCodex(options(fixture)), /unsupported target thread/);
  assert.ok(fixture.requests.every(r => r.method !== 'turn/start'));
});

test('SSH normalizes UUID casing for exact lookup, response matching, and discovery', async () => {
  const id = 'a1234567-bcde-f123-abcd-123456789abc';
  const fixture = sshFixture({ thread: { id: id.toUpperCase() }, loaded: [id.toUpperCase(), id] });
  const receipt = await sendToCodex({ ...options(fixture), threadId: id.toUpperCase() });
  assert.equal(receipt.threadId, id);
  const chats = await listCodexChats(options(fixture));
  assert.deepEqual(chats.map(chat => chat.thread_id), [id]);
  assert.ok(fixture.requests.filter(r => r.method === 'thread/read' || r.method === 'turn/start')
    .every(r => r.params.threadId === id));
});

test('SSH discovery bounds and normalizes display titles while preserving valid cwd', async () => {
  const fixture = sshFixture({ thread: { name: `  Long\n title ${'x'.repeat(300)}  `, cwd: '/test/project with spaces' } });
  const [chat] = await listCodexChats(options(fixture));
  assert.equal(chat.title.length, 200);
  assert.match(chat.title, /^Long title x+/);
  assert.equal(chat.cwd, '/test/project with spaces');
});

for (const thread of [{ name: {} }, { preview: [] }, { cwd: {} }, { cwd: '/a\0b' }, { cwd: `/${'x'.repeat(4096)}` }]) {
  test(`SSH discovery rejects malformed metadata ${JSON.stringify(thread).slice(0, 80)}`, async () => {
    const fixture = sshFixture({ thread });
    await assert.rejects(listCodexChats(options(fixture)), /unsupported thread metadata/);
    assert.equal(fixture.acceptedTurns.length, 0);
  });
}

test('SSH discovery rejects malformed IDs before reading any thread', async () => {
  const fixture = sshFixture({ loaded: ['target-thread\nother'] });
  await assert.rejects(
    listCodexChats(options(fixture)),
    err => err.reason === 'protocol_incompatible' && /Unsupported Codex SSH loaded-thread catalog\./.test(err.message),
  );
  assert.ok(fixture.requests.every(r => r.method !== 'thread/read'));
});

test('SSH refuses an invalid WebSocket handshake before any RPC or turn', async () => {
  const fixture = sshFixture({ handshake: 'invalid' });
  await assert.rejects(sendToCodex(options(fixture)), /handshake/);
  assert.equal(fixture.requests.length, 0);
});

test('SSH rejects option-like or shell-like host aliases before launching a process', async () => {
  const fixture = sshFixture();
  for (const alias of ['-oProxyCommand=touch bad', 'host;touch bad', 'user@host', 'host\nother', '']) {
    await assert.rejects(sendToCodex({ ...options(fixture), sshHostAlias: alias }), /SSH host alias/);
  }
  assert.equal(fixture.launches.length, 0);
});

for (const config of [{ dropTurn: true }, { rpcError: true }, { malformedTurn: true }]) {
  test(`SSH marks post-submit failure uncertain without retry: ${JSON.stringify(config)}`, async () => {
    const fixture = sshFixture(config);
    await assert.rejects(sendToCodex(options(fixture)), assertUnknown);
    assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 1);
    assert.equal(fixture.launches.length, 1);
  });
}

for (const config of [{ dropTurn: true }, { rpcError: true }, { malformedTurn: true }]) {
  test(`SSH uncertainty remains visible in the MCP tools/call response: ${JSON.stringify(config)}`, async t => {
    const fixture = sshFixture(config);
    const input = new PassThrough(), output = new PassThrough();
    const done = runMcpServer({ input, output, env: { MULTI_AGENT_BRIDGE_LOG: 'off' },
      executor: (_name, _args, context) => sendToCodex({ ...options(fixture), signal: context.signal }) });
    t.after(async () => { input.end(); await done; });
    const reply = async message => {
      const received = once(output, 'data', { signal: AbortSignal.timeout(2000) });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      return JSON.parse((await received)[0].toString());
    };
    await reply({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25',
      capabilities: {}, clientInfo: { name: 'ssh-uncertainty-test', version: '1' } } });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const response = await reply({ id: 2, method: 'tools/call', params: { name: 'send',
      arguments: { app: 'codex', target_id: 'target-thread', message: 'hello' } } });
    assert.equal(response.result.isError, true);
    const visible = response.result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    assert.equal(visible.split(uncertaintyNotice).length, 2);
    assert.equal(fixture.requests.filter(request => request.method === 'turn/start').length, 1);
  });
}

test('SSH cancellation before connection launches nothing', async () => {
  const fixture = sshFixture(); const controller = new AbortController(); controller.abort();
  await assert.rejects(sendToCodex({ ...options(fixture), signal: controller.signal }), e => e.name === 'AbortError');
  assert.equal(fixture.launches.length, 0);
});

test('SSH cancellation after turn transmission is uncertain and is not resent', async () => {
  const controller = new AbortController();
  const fixture = sshFixture({ dropTurn: true, onTurn: () => controller.abort() });
  await assert.rejects(sendToCodex({ ...options(fixture), signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    return assertUnknown(error);
  });
  assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 1);
});

test('SSH enforces the connection deadline even before its timer runs', async t => {
  let now = 0, expireDuringEncode = false;
  t.mock.method(performance, 'now', () => now);
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (expireDuringEncode && value?.method === 'turn/start') now += 1000;
    return stringify(value, ...args);
  });
  const expired = error => error.reason === 'route_unverified' && !error.deliveryUnknown;
  const read = sshFixture({ thread: { get preview() { now += 1000; return ''; } } });
  await assert.rejects(sendToCodex(options(read)), expired);
  assert.equal(read.requests.at(-1).method, 'thread/read');
  assert.ok(read.children[0].stdin.destroyed);

  expireDuringEncode = true;
  const encoding = sshFixture();
  await assert.rejects(sendToCodex(options(encoding)), expired);
  assert.equal(encoding.requests.at(-1).method, 'thread/read');
  expireDuringEncode = false;

  const onTurn = () => { now += 1000; };
  const refusal = sshFixture({ onTurn, rpcError: { code: -32603,
    message: 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Review }' } });
  await assert.rejects(sendToCodex(options(refusal)), expired);
  assert.equal(refusal.requests.at(-1).method, 'turn/start');
  const accepted = sshFixture({ onTurn });
  assert.equal((await sendToCodex(options(accepted))).turnId, 'accepted-turn');
  assert.equal(accepted.acceptedTurns.length, 1);
});

test('SSH times out a silent handshake and cleans up its subprocess', async () => {
  const fixture = sshFixture({ silent: true });
  await assert.rejects(sendToCodex({ ...options(fixture), timeoutMs: 30 }), error => error.reason === 'route_unverified' && /timeout/.test(error.message));
  assert.ok(fixture.children[0].stdin.destroyed);
  assert.equal(fixture.requests.length, 0);
});

test('LF04: close in the read response preserves a pre-write SSH route failure', async () => {
  const f = sshFixture({ closeAfterRead: true });
  await assert.rejects(sendToCodex(options(f)), e => e.reason === 'route_unavailable' && !e.deliveryUnknown);
  assert.equal(f.requests.some(request => request.method === 'turn/start'), false);
});

test('Wave 1C: listSshCodexChats skips threads that vanish mid-scan (target_unavailable) and still fails on other RPC errors', async () => {
  function wsFrame(text) {
    const payload = Buffer.from(text);
    const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
    header[0] = 0x81;
    header[1] = payload.length < 126 ? payload.length : 126;
    if (header.length === 4) header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  function makeCustomSsh(onRequest) {
    return () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.stdout.end(); child.stdin.destroy(); queueMicrotask(() => child.emit('close', 0, 'SIGTERM')); return true; };
      let pending = Buffer.alloc(0);
      let upgraded = false;
      child.stdin.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        if (!upgraded) {
          const end = pending.indexOf('\r\n\r\n');
          if (end < 0) return;
          const headers = pending.subarray(0, end).toString();
          const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(headers)[1];
          const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
          pending = pending.subarray(end + 4);
          upgraded = true;
          child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        }
        for (;;) {
          if (pending.length < 2) return;
          const opcode = pending[0] & 15;
          let length = pending[1] & 127, offset = 2;
          if (length === 126) { if (pending.length < 4) return; length = pending.readUInt16BE(2); offset = 4; }
          if (pending.length < offset + 4 + length) return;
          const mask = pending.subarray(offset, offset + 4);
          const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
          pending = pending.subarray(offset + 4 + length);
          if (opcode !== 1) continue;
          const req = JSON.parse(payload.toString());
          if (req.id === undefined) continue;
          const reply = onRequest(req);
          child.stdout.write(wsFrame(JSON.stringify({ id: req.id, ...reply })));
        }
      });
      return child;
    };
  }

  // 1. Mid-scan thread-not-found (-32600) is skipped cleanly while valid threads before & after are returned.
  const vanishSpawn = makeCustomSsh(req => {
    if (req.method === 'initialize') return { result: { userAgent: 'codex-test' } };
    if (req.method === 'thread/loaded/list') return { result: { data: ['chat-1', 'vanished-chat', 'chat-2'] } };
    if (req.method === 'thread/read') {
      if (req.params.threadId === 'vanished-chat') {
        return { error: { code: -32600, message: 'thread not found: vanished-chat' } };
      }
      return {
        result: {
          thread: {
            id: req.params.threadId,
            name: `Chat ${req.params.threadId}`,
            cwd: '/repo',
            status: { type: 'idle' },
          },
        },
      };
    }
    assert.fail(`Unexpected method ${req.method}`);
  });
  const chats = await listCodexChats({ sshHostAlias: 'codex-test-host', spawnImpl: vanishSpawn, timeoutMs: 2000 });
  assert.deepEqual(chats.map(c => c.thread_id), ['chat-1', 'chat-2']);

  // 2. Non-target_unavailable RPC errors (e.g., access_denied / internal_error) still propagate.
  const deniedSpawn = makeCustomSsh(req => {
    if (req.method === 'initialize') return { result: { userAgent: 'codex-test' } };
    if (req.method === 'thread/loaded/list') return { result: { data: ['chat-1'] } };
    if (req.method === 'thread/read') return { error: { code: -32600, message: 'permission denied' } };
    assert.fail(`Unexpected method ${req.method}`);
  });
  await assert.rejects(
    listCodexChats({ sshHostAlias: 'codex-test-host', spawnImpl: deniedSpawn, timeoutMs: 2000 }),
    err => err.reason === 'access_denied',
  );
});

test('R1-11: SSH preserves BRIDGE_DEADLINE and BRIDGE_OUTPUT_BUSY on pre-aborted and mid-flight signals', async () => {
  const makeBusy = () => Object.assign(new Error('Bridge server output is busy.'), {
    code: 'BRIDGE_OUTPUT_BUSY',
    reason: 'server_busy',
  });

  // 1. Pre-aborted BRIDGE_DEADLINE and BRIDGE_OUTPUT_BUSY reject without spawning ssh.
  for (const [label, reason, code, expectedReason] of [
    ['deadline', new CallDeadlineError({ phase: 'dispatch', elapsedMs: 500, deadlineMs: 55_000 }), 'BRIDGE_DEADLINE', 'deadline'],
    ['busy', makeBusy(), 'BRIDGE_OUTPUT_BUSY', 'server_busy'],
  ]) {
    const fixture = sshFixture();
    const ac = new AbortController();
    ac.abort(reason);
    await assert.rejects(
      sendToCodex({ ...options(fixture), signal: ac.signal }),
      err => {
        assert.equal(err.code, code, label);
        assert.equal(err.reason, expectedReason, label);
        assert.notEqual(err.deliveryUnknown, true, label);
        return true;
      },
    );
    assert.equal(fixture.launches.length, 0, `${label}: pre-aborted signal must not spawn ssh`);
  }

  // 2. Mid-flight BRIDGE_DEADLINE and BRIDGE_OUTPUT_BUSY after turn transmission preserve code, reason, and deliveryUnknown.
  for (const [label, makeReason, code, expectedReason] of [
    ['mid-flight deadline', () => new CallDeadlineError({ phase: 'dispatch', elapsedMs: 700, deadlineMs: 55_000 }), 'BRIDGE_DEADLINE', 'deadline'],
    ['mid-flight busy', makeBusy, 'BRIDGE_OUTPUT_BUSY', 'server_busy'],
  ]) {
    const ac = new AbortController();
    const fixture = sshFixture({ dropTurn: true, onTurn: () => ac.abort(makeReason()) });
    await assert.rejects(
      sendToCodex({ ...options(fixture), signal: ac.signal }),
      err => {
        assert.equal(err.code, code, label);
        assert.equal(err.reason, expectedReason, label);
        return assertUnknown(err);
      },
    );
    assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 1);
  }
});

test('R5-P1-1: SshRpc ignores stdin EPIPE so early SSH close preserves stderr diagnosis and tags non-close errors', async () => {
  // 1. Early SSH exit with stdin EPIPE before stderr + close preserves ssh_auth_denied and ssh_host_key with nextAction.
  for (const [label, stderrText, expectedReason, expectedAction] of [
    [
      'ssh_auth_denied',
      'Permission denied (publickey,keyboard-interactive).\n',
      'ssh_auth_denied',
      'Check authorized noninteractive authentication for the selected alias.',
    ],
    [
      'ssh_host_key',
      'Host key verification failed.\n',
      'ssh_host_key',
      'Verify the configured host key with its operator.',
    ],
  ]) {
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (...args) => {
        // Simulate EPIPE arriving on stdin before stderr finishes draining and close fires.
        queueMicrotask(() => {
          child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          child.stderr.end(stderrText);
          child.stderr.once('end', () => child.emit('close', 255));
        });
        return origWrite(...args);
      };
      return child;
    };
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: `epipe-${label}`,
        message: 'hello',
        spawnImpl,
        timeoutMs: 1000,
      }),
      err => {
        assert.equal(err.reason, expectedReason, `${label}: expected ${expectedReason}, got ${err.reason} (${err.message})`);
        assert.equal(err.nextAction, expectedAction, `${label}: nextAction must be preserved`);
        assert.doesNotMatch(err.message, /Could not write to the configured SSH proxy/);
        return true;
      },
    );
  }

  // 2. Non-close spawn / stream I/O errors are tagged route_unavailable.
  for (const [label, makeSpawn] of [
    ['spawn error event', () => () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn /usr/bin/ssh ENOENT'), { code: 'ENOENT' })));
      return child;
    }],
    ['missing stdio streams', () => () => {
      const child = new EventEmitter();
      child.kill = () => true;
      return child;
    }],
    ['stdout error event', () => () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => child.stdout.emit('error', new Error('stream read failure')));
      return child;
    }],
  ]) {
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: `io-${label}`,
        message: 'hello',
        spawnImpl: makeSpawn(),
        timeoutMs: 1000,
      }),
      err => {
        assert.equal(err.reason, 'route_unavailable', `${label}: expected route_unavailable, got ${err.reason}`);
        return true;
      },
    );
  }

  // 3. WebSocket handshake and frame violations are tagged protocol_incompatible.
  const badHandshake = sshFixture({ handshake: 'invalid' });
  await assert.rejects(
    sendToCodex(options(badHandshake)),
    err => err.reason === 'protocol_incompatible' && /handshake/i.test(err.message),
  );

  const badFrameSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    let pending = Buffer.alloc(0);
    child.stdin.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = pending.subarray(0, end).toString();
      const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(headers)?.[1];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      // Send a frame with reserved bits set (0xc1).
      child.stdout.write(Buffer.from([0xc1, 0x00]));
    });
    return child;
  };
  await assert.rejects(
    sendToCodex({
      sshHostAlias: 'codex-test-host',
      threadId: 'target-thread',
      messageId: 'bad-frame',
      message: 'hello',
      spawnImpl: badFrameSpawn,
      timeoutMs: 1000,
    }),
    err => err.reason === 'protocol_incompatible' && /frame/i.test(err.message),
  );
});

test('R6-P2-1: SSH catalog protocol errors are tagged protocol_incompatible while caller threadId validation stays invalid_argument', async () => {
  // 1. Malformed thread metadata in summary() is tagged protocol_incompatible.
  for (const thread of [{ name: {} }, { preview: [] }, { cwd: {} }, { cwd: '/a\0b' }, { cwd: `/${'x'.repeat(4096)}` }]) {
    const fixture = sshFixture({ thread });
    await assert.rejects(
      listCodexChats(options(fixture)),
      err => err.reason === 'protocol_incompatible' && /Codex SSH returned unsupported thread metadata\./.test(err.message),
    );
    assert.equal(fixture.acceptedTurns.length, 0);
  }

  // 2. Malformed remote loaded.data items in listSshCodexChats() are tagged protocol_incompatible before any thread/read.
  for (const badLoaded of [['target-thread\nother'], ['target-thread\0other'], [123], ['   '], ['x'.repeat(513)]]) {
    const fixture = sshFixture({ loaded: badLoaded });
    await assert.rejects(
      listCodexChats(options(fixture)),
      err => err.reason === 'protocol_incompatible' && /Unsupported Codex SSH loaded-thread catalog\./.test(err.message),
    );
    assert.ok(fixture.requests.every(r => r.method !== 'thread/read'));
  }

  // 3. Caller-supplied invalid options.threadId in sendSshCodex() remains tagged invalid_argument without spawning SSH.
  for (const badThreadId of ['target-thread\nother', 'target-thread\0other', '', '   ', 123, 'x'.repeat(513)]) {
    const fixture = sshFixture();
    await assert.rejects(
      sendToCodex({ ...options(fixture), threadId: badThreadId }),
      err => err.reason === 'invalid_argument',
    );
    assert.equal(fixture.launches.length, 0);
  }
});

test('R7-2: SSH rejects invalid header-only control, binary, fragmentation, and oversize-fragment frames without waiting for payload bytes', async () => {
  function headerOnlySpawn(buildBytes) {
    return () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.stdin.destroy(); return true; };
      let pending = Buffer.alloc(0);
      let sent = false;
      child.stdin.on('data', chunk => {
        if (sent) return;
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        sent = true;
        const headers = pending.subarray(0, end).toString();
        const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(headers)[1];
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        child.stdout.write(buildBytes());
      });
      return child;
    };
  }

  const half = 4 * 1024 * 1024 + 1;
  const firstFragHdr = Buffer.alloc(10);
  firstFragHdr[0] = 0x01;
  firstFragHdr[1] = 127;
  firstFragHdr.writeBigUInt64BE(BigInt(half), 2);
  const secondFragHdr = Buffer.alloc(10);
  secondFragHdr[0] = 0x80;
  secondFragHdr[1] = 127;
  secondFragHdr.writeBigUInt64BE(BigInt(half), 2);

  const cases = [
    ['fragmented control header', () => Buffer.from([0x09, 10]), /frame length/],
    ['1-byte close header', () => Buffer.from([0x88, 1]), /frame length/],
    ['reserved control opcode header', () => Buffer.from([0x8b, 10]), /Unsupported/],
    ['binary frame header without payload', () => Buffer.from([0x82, 126, 0x10, 0x00]), /Unsupported/],
    ['stray continuation header without payload', () => Buffer.from([0x80, 100]), /Unsupported/],
    ['nested text frame header while fragmenting', () => Buffer.concat([Buffer.from([0x01, 4, 0x7b, 0x22, 0x61, 0x22]), Buffer.from([0x81, 100])]), /fragmented message/],
    ['oversize fragment continuation header without payload', () => Buffer.concat([firstFragHdr, Buffer.alloc(half, 0x61), secondFragHdr]), /exceeds the transport limit/],
  ];

  for (const [label, buildBytes, pattern] of cases) {
    const started = performance.now();
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: `hdr-${label}`,
        message: 'hello',
        spawnImpl: headerOnlySpawn(buildBytes),
        timeoutMs: 3000,
      }),
      err => {
        assert.equal(err.reason, 'protocol_incompatible', `${label}: got ${err.reason} (${err.message})`);
        assert.match(err.message, pattern, label);
        return true;
      },
    );
    assert.ok(performance.now() - started < 1500, `${label}: must reject immediately without waiting for timeout`);
  }
});

test('R9 C4-P1-2, P1-3 & P1-4: SSH close destroys all streams with SIGKILL escalation, pre-upgrade stdout EOF settles via 250 ms grace timer, and MAX_FRAGMENTS is enforced', async t => {
  // 1. Pre-upgrade stdout EOF without close ends stdin and settles via 250 ms grace timer with stderr classification.
  for (const [label, stderrText, expectedReason] of [
    ['host key stderr', 'Host key verification failed.\n', 'ssh_host_key'],
    ['auth denied stderr', 'Permission denied (publickey).\n', 'ssh_auth_denied'],
    ['generic EOF', '', 'route_unavailable'],
  ]) {
    let stdinEnded = false;
    let unrefCalled = false;
    const kills = [];
    let childRef;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.unref = () => { unrefCalled = true; };
      child.kill = sig => { kills.push(sig); return true; };
      child.stdin.on('finish', () => { stdinEnded = true; });
      child.stdin.once('data', () => {
        if (stderrText) child.stderr.write(stderrText);
        child.stdout.end();
      });
      childRef = child;
      return child;
    };
    const started = performance.now();
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: `r9-eof-${label}`,
        message: 'hello',
        spawnImpl,
        timeoutMs: 5000,
      }),
      err => err.reason === expectedReason,
      label,
    );
    assert.ok(performance.now() - started < 1500, `${label}: must settle via 250 ms grace timer, not 5 s timeout`);
    assert.equal(stdinEnded, true, `${label}: must call child.stdin.end()`);
    assert.equal(unrefCalled, true, `${label}: close() must call child.unref()`);
    assert.equal(childRef.stdin.destroyed, true, `${label}: stdin must be destroyed`);
    assert.equal(childRef.stdout.destroyed, true, `${label}: stdout must be destroyed`);
    assert.equal(childRef.stderr.destroyed, true, `${label}: stderr must be destroyed`);
    assert.equal(kills[0], 'SIGTERM', `${label}: close() must send SIGTERM`);
    // Emitting 'exit' cancels any pending SIGKILL escalation cleanly.
    childRef.emit('exit', 1, null);
  }

  // 2. SIGKILL escalation fires after 1500 ms if child does not exit, and is cancelled if child emits 'exit' or 'close'.
  await t.test('SIGKILL escalation timer fires at 1500 ms and clears on exit/close', async sub => {
    const scheduled = [];
    const cleared = new Set();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    sub.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
      const handle = realSetTimeout(fn, ms, ...rest);
      scheduled.push({ fn, ms, handle, unrefd: false });
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        scheduled.at(-1).unrefd = true;
        return origUnref?.();
      };
      return handle;
    });
    sub.mock.method(globalThis, 'clearTimeout', handle => {
      cleared.add(handle);
      return realClearTimeout(handle);
    });

    const kills = [];
    let childRef;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = sig => { kills.push(sig); return true; };
      child.unref = () => {};
      child.stdin.once('data', () => {
        child.stdout.emit('error', new Error('broken pipe'));
      });
      childRef = child;
      return child;
    };
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: 'r9-sigkill',
        message: 'hello',
        spawnImpl,
        timeoutMs: 5000,
      }),
      err => err.reason === 'route_unavailable',
    );
    const sigkillEntry = scheduled.find(entry => entry.ms === 1500);
    assert.ok(sigkillEntry, 'expected 1500 ms SIGKILL escalation timer');
    assert.equal(sigkillEntry.unrefd, true, 'SIGKILL escalation timer must be unref()d');
    assert.deepEqual(kills, ['SIGTERM']);
    // Emitting stderr data after close must be ignored without throwing.
    assert.doesNotThrow(() => childRef.stderr.emit('data', 'late stderr'));
    // Triggering the escalation callback sends SIGKILL when child has not exited.
    realClearTimeout(sigkillEntry.handle);
    sigkillEntry.fn();
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);

    // Verify a child that emits 'exit' clears its SIGKILL timer.
    scheduled.length = 0;
    cleared.clear();
    kills.length = 0;
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: 'r9-sigkill-clear',
        message: 'hello',
        spawnImpl,
        timeoutMs: 5000,
      }),
      err => err.reason === 'route_unavailable',
    );
    const secondTimer = scheduled.find(entry => entry.ms === 1500);
    assert.ok(secondTimer);
    childRef.emit('exit', 0, 'SIGTERM');
    assert.equal(cleared.has(secondTimer.handle), true, 'child exit must clear SIGKILL escalation timer');
  });

  // 3. SshRpc.receive enforces MAX_FRAGMENTS = 4096 (allows 4096 fragments, rejects 4097th immediately).
  const makeFragSpawn = fragmentCount => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 0, 'SIGTERM'); return true; };
    let pending = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        const headers = pending.subarray(0, end).toString();
        const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(headers)[1];
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const json = Buffer.from(JSON.stringify({ id: 1, result: { userAgent: 'ssh-frag' } }));
        const frames = [Buffer.concat([Buffer.from([0x01, json.length - 1]), json.subarray(0, json.length - 1)])];
        for (let i = 1; i < fragmentCount - 1; i++) frames.push(Buffer.from([0x00, 0x00]));
        frames.push(Buffer.from([0x80, 1, json[json.length - 1]]));
        child.stdout.write(Buffer.concat(frames));
      }
    });
    return child;
  };

  // MAX_FRAGMENTS + 1 rejects immediately with protocol_incompatible.
  await assert.rejects(
    listCodexChats({ sshHostAlias: 'codex-test-host', spawnImpl: makeFragSpawn(MAX_FRAGMENTS + 1), timeoutMs: 3000 }),
    err => err.reason === 'protocol_incompatible' && /fragment/i.test(err.message),
  );
  // Exactly MAX_FRAGMENTS passes the initialize decode cleanly (and only stops later when thread/loaded/list isn't answered or closed).
  const okFixture = sshFixture();
  const wrappedSpawn = (...args) => {
    const child = okFixture.spawnImpl(...args);
    const origWrite = child.stdout.write.bind(child.stdout);
    let fragmentedInit = false;
    child.stdout.write = data => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (!fragmentedInit && buf.length > 2 && buf[0] === 0x81) {
        fragmentedInit = true;
        const len = buf[1] < 126 ? buf[1] : buf.readUInt16BE(2);
        const hdrLen = buf[1] < 126 ? 2 : 4;
        const body = buf.subarray(hdrLen, hdrLen + len);
        const parts = [Buffer.concat([Buffer.from([0x01, body.length - 1]), body.subarray(0, body.length - 1)])];
        for (let i = 1; i < MAX_FRAGMENTS - 1; i++) parts.push(Buffer.from([0x00, 0x00]));
        parts.push(Buffer.from([0x80, 1, body[body.length - 1]]));
        return origWrite(Buffer.concat(parts));
      }
      return origWrite(data);
    };
    return child;
  };
  const chats = await listCodexChats({ sshHostAlias: 'codex-test-host', spawnImpl: wrappedSpawn, timeoutMs: 3000 });
  assert.equal(chats.length, 1);
});

test('R10 C4-P1-2, C4-P2-2 & C4-P2-4: SSH exit-with-open-stdio grace timer, latin1 handshake decoding, and spawn-error killTimer guard', async t => {
  // 1. C4-P1-2: Pre-upgrade child 'exit' (code 127) with open stdio (no stdout.end or close) ends stdin and settles via 250 ms grace timer with ssh_executable_missing.
  let preStdinEnded = false;
  const preExitSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    child.unref = () => {};
    child.stdin.on('finish', () => { preStdinEnded = true; });
    child.stdin.once('data', () => {
      child.stderr.write('sh: codex: command not found\n');
      child.exitCode = 127;
      child.emit('exit', 127, null);
    });
    return child;
  };
  const tPre = performance.now();
  await assert.rejects(
    sendToCodex({
      sshHostAlias: 'codex-test-host',
      threadId: 'target-thread',
      messageId: 'r10-ssh-pre-exit',
      message: 'hello',
      spawnImpl: preExitSpawn,
      timeoutMs: 5000,
    }),
    err => err.reason === 'ssh_executable_missing',
  );
  assert.ok(performance.now() - tPre < 1500, 'pre-upgrade exit with open stdio must settle via 250 ms grace timer');
  assert.equal(preStdinEnded, true, 'scheduleEndGrace must end child.stdin');

  // 2. C4-P1-2: Post-upgrade child 'exit' with open stdio settles via 250 ms grace timer instead of waiting for timeoutMs.
  const postExitSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    child.unref = () => {};
    let pending = Buffer.alloc(0);
    let upgraded = false;
    child.stdin.on('data', chunk => {
      if (upgraded) return;
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) return;
      upgraded = true;
      const headers = pending.subarray(0, end).toString('latin1');
      const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(headers)[1];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      child.stdout.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      // Child exits after upgrade while stdio remains open (descendant holds FDs).
      setImmediate(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
    });
    return child;
  };
  const tPost = performance.now();
  await assert.rejects(
    listCodexChats({ sshHostAlias: 'codex-test-host', spawnImpl: postExitSpawn, timeoutMs: 5000 }),
    err => err.reason === 'route_unavailable',
  );
  assert.ok(performance.now() - tPost < 1500, 'post-upgrade exit with open stdio must settle via 250 ms grace timer');

  // 3. C4-P2-2: Handshake decoding uses latin1 (not ascii), so high-bit bytes cannot spoof HTTP/1.1 401 or a matching Sec-WebSocket-Accept.
  const makeHandshakeSpawn = buildHead => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    let pending = Buffer.alloc(0);
    let replied = false;
    child.stdin.on('data', chunk => {
      if (replied) return;
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) return;
      replied = true;
      const key = /Sec-WebSocket-Key: ([^\r]+)/i.exec(pending.subarray(0, end).toString('latin1'))[1];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      child.stdout.write(buildHead(accept));
    });
    return child;
  };
  // 3a. High-bit-corrupted Sec-WebSocket-Accept would pass under 'ascii' bit-stripping, must fail under 'latin1'.
  await assert.rejects(
    listCodexChats({
      sshHostAlias: 'codex-test-host',
      spawnImpl: makeHandshakeSpawn(accept => {
        const prefix = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ', 'latin1');
        const corrupted = Buffer.from(accept, 'latin1');
        corrupted[0] |= 0x80;
        return Buffer.concat([prefix, corrupted, Buffer.from('\r\n\r\n', 'latin1')]);
      }),
      timeoutMs: 2000,
    }),
    err => err.reason === 'protocol_incompatible' && /handshake/i.test(err.message),
  );
  // 3b. High-bit-aliased "HTTP/1.1 401" must NOT classify as access_denied.
  await assert.rejects(
    listCodexChats({
      sshHostAlias: 'codex-test-host',
      spawnImpl: makeHandshakeSpawn(() => {
        const spoofed = Buffer.from('HTTP/1.1 401 Unauthorized', 'latin1');
        for (let i = 0; i < spoofed.length; i++) spoofed[i] |= 0x80;
        return Buffer.concat([spoofed, Buffer.from('\r\n\r\n', 'latin1')]);
      }),
      timeoutMs: 2000,
    }),
    err => err.reason === 'protocol_incompatible' && /handshake/i.test(err.message),
  );

  // 4. C4-P2-4: child 'error' sets childExited = true and never arms the 1500 ms SIGKILL timer.
  await t.test('child error never arms SIGKILL escalation timer', async sub => {
    const scheduled = [];
    const realSetTimeout = globalThis.setTimeout;
    sub.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
      scheduled.push(ms);
      return realSetTimeout(fn, ms, ...rest);
    });
    const spawnErrImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => true;
      child.unref = () => {};
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn /usr/bin/ssh ENOENT'), { code: 'ENOENT' })));
      return child;
    };
    await assert.rejects(
      sendToCodex({
        sshHostAlias: 'codex-test-host',
        threadId: 'target-thread',
        messageId: 'r10-ssh-spawn-err',
        message: 'hello',
        spawnImpl: spawnErrImpl,
        timeoutMs: 5000,
      }),
      err => err.reason === 'route_unavailable',
    );
    assert.equal(scheduled.includes(1500), false, `spawn error must not arm 1500 ms SIGKILL timer; saw ${JSON.stringify(scheduled)}`);
  });
});

test('R13 C4-P1-1 & C4-P2-1: SshRpc binding-deadline timer handling and sendSshCodex pre-connect alias/write-reserve validation', async t => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  // 1. C4-P1-1: Binding call signal (remainingMs(signal) <= timeoutMs) skips arming SshRpc.timer and lets BRIDGE_DEADLINE win.
  await t.test('binding deadline skips SshRpc.timer and closes safely with timer === null', async sub => {
    const keepAlive = realSetTimeout(() => {}, 5_000);
    try {
      const call = startCall({ deadlineMs: 80 });
      sub.after(() => call.dispose());
      setCallPhase(call.signal, 'route');

      const sshTimers = [];
      let capture = true;
      sub.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
        if (capture) sshTimers.push(delay);
        return realSetTimeout(fn, delay, ...rest);
      });

      const fixture = sshFixture({ silent: true });
      await assert.rejects(
        listCodexChats({
          sshHostAlias: 'codex-test-host',
          signal: call.signal,
          spawnImpl: fixture.spawnImpl,
          timeoutMs: 1_000,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
      );
      capture = false;
      assert.equal(sshTimers.includes(1_000), false, `binding signal must not arm 1000 ms SshRpc.timer; saw ${JSON.stringify(sshTimers)}`);
      assert.equal(sshTimers.some(ms => ms >= 900 && ms <= 1_001), false, `unexpected SshRpc timer delay: ${JSON.stringify(sshTimers)}`);
    } finally {
      realClearTimeout(keepAlive);
    }
  });

  // 2. C4-P1-1: Non-binding SshRpc.timer ceils fractional remaining delay and checks throwIfStopped(signal) before timeoutError().
  await t.test('non-binding SshRpc.timer ceils delay and yields to monotonically expired BRIDGE_DEADLINE', async sub => {
    let fakeNow = 10_000.0;
    let nowCount = 0;
    sub.mock.method(performance, 'now', () => {
      nowCount++;
      // Advance by 0.4 ms right after this.deadline = monotonicNow() + timeoutMs so deadline - now = 999.6 ms.
      if (nowCount === 4) fakeNow += 0.4;
      return fakeNow;
    });

    const call = startCall({ deadlineMs: 2_000, startedAt: fakeNow });
    sub.after(() => call.dispose());
    setCallPhase(call.signal, 'route');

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

    const fixture = sshFixture({ silent: true });
    nowCount = 0;
    capture = true;
    const pending = listCodexChats({
      sshHostAlias: 'codex-test-host',
      signal: call.signal,
      spawnImpl: fixture.spawnImpl,
      timeoutMs: 1_000,
    });
    capture = false;

    assert.equal(captured.length, 1);
    assert.equal(captured[0].delay, 1_000, 'SshRpc.timer must ceil fractional remaining delay 999.6 ms to 1000 ms');

    // Expire call monotonically past 2000 ms before its own timer fires, then trigger SshRpc.timer callback.
    fakeNow += 3_000;
    captured[0].fn();
    await assert.rejects(
      pending,
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.phase === 'route',
    );
    assert.equal(captured[0].cancelled, true);
  });

  // 3. C4-P2-1: sendSshCodex validates sshHostAlias and calls beforeWrite(signal) BEFORE connected(options) (0 SSH spawns).
  await t.test('sendSshCodex validates alias and enforces write reserve before spawning SSH', async sub => {
    const fixture = sshFixture();
    const shortCall = startCall({ deadlineMs: 2_000 }); // < 5 s WRITE_RESERVE_MS
    sub.after(() => shortCall.dispose());
    setCallPhase(shortCall.signal, 'dispatch');

    // 3a. Valid alias + exhausted write reserve -> BRIDGE_DEADLINE before connected(), 0 spawns.
    await assert.rejects(
      sendToCodex({ ...options(fixture), signal: shortCall.signal }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && /write reserve/.test(err.message) && !err.deliveryUnknown,
    );
    assert.equal(fixture.launches.length, 0, 'sendSshCodex must not spawn SSH when write reserve is exhausted');

    // 3b. Invalid alias + exhausted write reserve -> setup_incomplete (validateSshHostAlias runs before beforeWrite), 0 spawns.
    await assert.rejects(
      sendToCodex({ ...options(fixture), sshHostAlias: '-oProxyCommand=bad', signal: shortCall.signal }),
      err => err.reason === 'setup_incomplete' && /SSH host alias/.test(err.message),
    );
    assert.equal(fixture.launches.length, 0);
  });
});
