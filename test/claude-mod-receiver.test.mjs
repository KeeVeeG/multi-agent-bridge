import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { createClaudeModInbox, sendToClaudeMod } from '../lib/providers/claude/mod-inbox.mjs';
import { claudeModReceiver } from '../lib/providers/claude/mod-receiver.mjs';
import { register } from '../hooks/receive.js';
import { runMcpServer } from '../scripts/mcp.mjs';

const endpoint = { sessionId: randomUUID(), pid: 123, procStart: '100', pidDomain: 'machine', entrypoint: 'cli', socketPath: '/private/inbox', token: 'test' };
const args = { action: 'take', instance: randomUUID(), session_id: endpoint.sessionId };
const context = { callerSessionId: endpoint.sessionId, signal: new AbortController().signal,
  metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
const reason = expected => error => error.reason === expected;

test('only an interactive main Claude plugin call can bind its own session', async () => {
  let parent = endpoint;
  const receiver = claudeModReceiver({ resolve: async () => parent, open: () => assert.fail('Unexpected receiver') });
  for (const metadata of [{}, { 'claudecode/toolUseId': 'toolu_model' }, { ...context.metadata, 'claudecode/agentId': 'child' }]) {
    await assert.rejects(receiver.call(args, { ...context, metadata }), reason('access_denied'));
  }
  await assert.rejects(receiver.call({ ...args, id: 'foreign' }, context), reason('invalid_argument'));
  await assert.rejects(receiver.call(args, { ...context, callerSessionId: null }), reason('caller_changed'));
  await assert.rejects(receiver.call({ ...args, session_id: 'other' }, context), reason('caller_changed'));
  parent = { ...endpoint, entrypoint: 'sdk-cli' };
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
});

test('one mod owns the pending claim and settles it only after another caller proof', async () => {
  const settled = [];
  let proofs = 0, closed = 0;
  const inbox = { take: async () => ({ id: '1', text: 'peer text' }), renew() {}, settle(id, accepted) { settled.push([id, accepted]); return true; }, close() { closed++; } };
  const receiver = claudeModReceiver({ resolve: async () => { proofs++; return endpoint; }, open: () => inbox });
  const offered = { id: '1', text: 'peer text', recoverable: true, nativeHandoff: true };
  assert.deepEqual(await receiver.call(args, context), offered);
  assert.equal(proofs, 2);
  const ack = { ...args, action: 'settle', id: '1', accepted: true };
  assert.deepEqual(await receiver.call(args, context), offered);
  await assert.rejects(receiver.call({ ...ack, instance: randomUUID() }, context), reason('access_denied'));
  await assert.rejects(receiver.call({ ...ack, id: 'other' }, context), reason('invalid_argument'));
  assert.deepEqual(await receiver.call(ack, context), {});
  assert.deepEqual(await receiver.call(ack, context), {});
  await assert.rejects(receiver.call({ ...ack, accepted: false }, context), reason('invalid_argument'));
  assert.deepEqual(settled, [['1', true]]);
  assert.deepEqual(await receiver.call({ ...args, action: 'close' }, context), {});
  await receiver.close();
  assert.equal(closed, 1);
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
});

test('a renewing mod keeps its queue through a long submission; a silent one hands it to the native inbox', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = [], abandoned = [], accepted = [], forwarded = [];
  let closed = 0, renewed = 0;
  const receiver = claudeModReceiver({ resolve: async () => endpoint, forward: async (...call) => { forwarded.push(call.slice(0, 2)); },
    open: () => ({
      take: () => queue.shift(), renew() { renewed++; },
      abandon(id) { abandoned.push(id); return true; },
      settle(id, ok) { assert.equal(ok, true); accepted.push(id); return true; },
      async close(pass) { closed++; for (const item of queue.splice(0)) await pass?.forward(item); },
    }) });
  assert.deepEqual(await receiver.call(args, context), { nativeHandoff: true });
  queue.push({ id: 'first', text: 'in progress' }, { id: 'second', text: 'waiting' });
  t.mock.timers.tick(20_000);
  assert.equal((await receiver.call(args, context)).id, 'first');
  for (let i = 0; i < 20; i++) { // Claude holds the prompt for 160 s; the mod renews every 8 s.
    t.mock.timers.tick(8_000);
    assert.deepEqual(await receiver.call({ ...args, action: 'renew' }, context), {});
  }
  assert.equal(closed, 0, 'a renewing client still owns the claim');
  assert.equal(renewed, 20);
  await assert.rejects(receiver.call({ ...args, action: 'abandon', id: 'second' }, context), reason('invalid_argument'));
  await assert.rejects(receiver.call({ ...args, instance: randomUUID() }, context), reason('access_denied'));
  await receiver.call({ ...args, action: 'abandon', id: 'first' }, context);
  assert.equal((await receiver.call(args, context)).id, 'second');
  t.mock.timers.tick(29_000);
  await receiver.call({ ...args, action: 'settle', id: 'second', accepted: true }, context);
  assert.deepEqual(abandoned, ['first']);
  assert.deepEqual(accepted, ['second']);
  // The hooks worker restarts: the old mod copy stops calling while a message waits.
  queue.push({ id: 'third', text: 'unread' });
  t.mock.timers.tick(29_999);
  await assert.rejects(receiver.call({ ...args, instance: randomUUID() }, context), reason('access_denied'));
  t.mock.timers.tick(1);
  assert.equal(closed, 1, 'a silent instance releases the window even with queued work');
  assert.deepEqual(forwarded, [[endpoint, { id: 'third', text: 'unread' }]]);
  assert.deepEqual(await receiver.call({ ...args, instance: randomUUID() }, context), { nativeHandoff: true }, 'the fresh copy can poll');
  await receiver.close();
});

test('a hand-off includes its unseen claim, a legacy close forwards followers, a session discard sends nothing', async () => {
  for (const [action, expected] of [['hand_off', ['refused after Esc', 'next']], ['close', ['next']], ['discard', []]]) {
    const queue = [{ id: 'one', text: 'refused after Esc' }, { id: 'two', text: 'next' }];
    const released = [], forwarded = [];
    const receiver = claudeModReceiver({ resolve: async () => endpoint,
      forward: async (target, item) => { assert.equal(target, endpoint); forwarded.push(item.text); },
      open: () => ({
        take() {
          if (!queue.length || queue[0].taken) return null;
          queue[0].taken = true;
          return { id: queue[0].id, text: queue[0].text };
        },
        release(id) {
          if (queue[0]?.id !== id || !queue[0].taken) return false;
          queue[0].taken = false;
          released.push(id);
          return true;
        },
        async close(pass) { for (const item of queue.splice(0)) if (pass && !item.taken) await pass.forward(item); },
      }) });
    const release = { ...args, action: 'release', id: 'one' };
    for (let i = 0; i < 2; i++) {
      assert.equal((await receiver.call(args, context)).id, 'one');
      assert.deepEqual(await receiver.call(release, context), {});
      assert.deepEqual(await receiver.call(release, context), {}, 'a repeated release after a lost reply');
    }
    assert.deepEqual(released, ['one', 'one'], 'each refusal releases the claim once');
    assert.equal((await receiver.call(args, context)).id, 'one');
    await assert.rejects(receiver.call({ ...args, action: 'close', id: 'one' }, context), reason('invalid_argument'));
    assert.deepEqual(await receiver.call({ ...args, action, ...(action === 'hand_off' ? { id: 'one' } : {}) }, context), {});
    await receiver.close();
    assert.deepEqual(forwarded, expected);
  }
});

test('a legacy negative settlement preserves an acknowledged head for close and finishes a refusal on the next take', async () => {
  for (const next of ['close', 'take']) {
    const queue = ['first', 'second'];
    const refused = [], forwarded = [];
    let active;
    const receiver = claudeModReceiver({ resolve: async () => endpoint, forward: async (_, item) => forwarded.push(item.text),
      open: () => ({
        take() { active = queue[0]; return { id: active, text: active, queued: true }; },
        release(id) { assert.equal(id, active); active = undefined; return true; },
        settle(id, accepted) {
          assert.equal(id, active);
          if (!accepted) refused.push(id);
          assert.equal(queue.shift(), id);
          active = undefined;
          return true;
        },
        async close(pass) { for (const text of queue.splice(0)) if (text !== active && pass) await pass.forward({ text }); },
      }) });
    try {
      assert.equal((await receiver.call(args, context)).id, 'first');
      const decline = { ...args, action: 'settle', id: 'first', accepted: false };
      await receiver.call(decline, context);
      await receiver.call(decline, context); // A lost settlement reply may repeat.
      assert.deepEqual(refused, []);
      if (next === 'close') {
        await receiver.call({ ...args, action: 'close' }, context);
      } else {
        assert.equal((await receiver.call(args, context)).id, 'second');
        await receiver.call({ ...args, action: 'settle', id: 'second', accepted: true }, context);
      }
    } finally { await receiver.close(); }
    assert.deepEqual(refused, next === 'take' ? ['first'] : []);
    assert.deepEqual(forwarded, next === 'close' ? ['first', 'second'] : []);
  }
});

test('a replacement mod in the same window cannot overtake the native hand-off', async () => {
  let startNative, finishNative;
  const nativeStarted = new Promise(resolve => { startNative = resolve; });
  const nativeCanFinish = new Promise(resolve => { finishNative = resolve; });
  const delivered = [];
  let opens = 0;
  const receiver = claudeModReceiver({
    resolve: async () => endpoint,
    open() {
      if (++opens === 1) return {
        take: () => null,
        async close(pass) { for (const text of ['A', 'B']) await pass.forward({ text }); },
      };
      return { take: () => ({ id: 'later', text: 'C' }), close() {} };
    },
    async forward(_target, { text }) {
      if (text === 'A') { startNative(); await nativeCanFinish; }
      delivered.push(text);
    },
  });
  await receiver.call(args, context);
  const closing = receiver.call({ ...args, action: 'hand_off' }, context);
  await nativeStarted;
  const replacement = { ...args, instance: randomUUID() };
  assert.deepEqual(await receiver.call(replacement, context), { nativeHandoff: true });
  assert.equal(opens, 1, 'the first native write is still in flight');
  finishNative();
  await closing;
  await new Promise(resolve => setImmediate(resolve)); // Let both writes and retire cleanup finish.
  delivered.push((await receiver.call(replacement, context)).text);
  await receiver.close();
  assert.deepEqual(delivered, ['A', 'B', 'C']);
});

test('a stopping server hands its queue over within ten seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let stop;
  const receiver = claudeModReceiver({ resolve: async () => endpoint,
    forward: (_target, _item, signal) => new Promise(resolve => { stop = signal; signal.addEventListener('abort', resolve); }),
    open: () => ({ take: () => null, async close(pass) { await pass.forward({ text: 'Claude is closing' }); } }) });
  await receiver.call(args, context);
  let done = false;
  const closing = receiver.close().then(() => { done = true; });
  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(stop.aborted, false);
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await closing;
  assert.equal(stop.aborted, true);
});

test('a session or credential switch during the long poll discards the old generation', async () => {
  let current = endpoint, closed = 0;
  const receiver = claudeModReceiver({ resolve: async () => current, open: () => ({
    async take() { current = { ...endpoint, token: 'replaced' }; return { id: '1', text: 'peer text' }; },
    settle: () => assert.fail('Uncertain receipt cannot be settled'), close() { closed++; },
  }) });
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
  assert.equal(closed, 1);
  await receiver.close();
});

test('a transient or cancelled final proof retains both the unexposed claim and its followers', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let proofs = 0, closed = 0, opened = 0;
    const queue = [{ id: 'one', text: 'only once' }, { id: 'two', text: 'next accepted' }];
    const receiver = claudeModReceiver({ resolve() {
      if (++proofs === 2) {
        if (cancel) controller.abort();
        else throw new Error('proof unavailable');
      }
      return endpoint;
    }, open() {
      opened++;
      return { take: () => queue.shift(), renew() {}, close: () => { closed++; }, settle: () => true };
    } });
    await assert.rejects(receiver.call(args, { ...context, signal: controller.signal }),
      cancel ? { code: 'ABORT_ERR' } : /proof unavailable/);
    assert.equal(closed, 0);
    for (const id of ['one', 'two']) {
      assert.equal((await receiver.call(args, context)).id, id);
      await receiver.call({ ...args, action: 'settle', id, accepted: true }, context);
    }
    assert.equal(opened, 1);
    await receiver.close();
  }
});

test('shutdown forwards a claim whose final proof failed only if the hook never received it', async () => {
  for (const exposed of [false, true]) for (const cancel of [false, true]) {
    const controller = new AbortController();
    const forwarded = [];
    let claimed = false, proofs = 0;
    const receiver = claudeModReceiver({
      resolve() {
        if (++proofs === (exposed ? 4 : 2)) {
          if (cancel) controller.abort();
          else throw new Error('proof unavailable');
        }
        return endpoint;
      },
      open: () => ({
        take() { claimed = true; return { id: 'first', text: 'A', queued: true }; },
        renew() {},
        release(id) { if (id !== 'first' || !claimed) return false; claimed = false; return true; },
        async close(pass) {
          if (!claimed || pass.exposedId === null) await pass.forward({ text: 'A' });
          await pass.forward({ text: 'B' });
        },
      }),
      forward: async (_target, item) => { forwarded.push(item.text); },
    });
    if (exposed) assert.equal((await receiver.call(args, context)).text, 'A');
    await assert.rejects(receiver.call(args, { ...context, signal: controller.signal }),
      cancel ? { code: 'ABORT_ERR' } : /proof unavailable/);
    await receiver.close();
    assert.deepEqual(forwarded, exposed ? ['B'] : ['A', 'B']);
  }
});

test('a disposition surviving an MCP server restart cannot hold up the next poll', async () => {
  const receiver = claudeModReceiver({ resolve: async () => endpoint, open: () => ({
    take: () => ({ id: 'fresh', text: 'from this generation' }), close() {},
  }) });
  assert.deepEqual(await receiver.call({ ...args, action: 'settle', id: 'prior', accepted: true }, context), {});
  assert.equal((await receiver.call(args, context)).id, 'fresh');
  await receiver.close();
});

test('a stale identity read cannot retire a replacement that bound while it was waiting', async () => {
  const replacement = { ...endpoint, sessionId: randomUUID() };
  let release, closed = 0;
  const first = new Promise(resolve => { release = resolve; });
  let proving = 0;
  const receiver = claudeModReceiver({ resolve: () => proving++ ? replacement : first, open: () => ({
    take: () => null, close: () => { closed++; },
  }) });
  const stale = receiver.call(args, context);
  const current = { ...args, session_id: replacement.sessionId, instance: randomUUID() };
  const caller = { ...context, callerSessionId: replacement.sessionId };
  assert.deepEqual(await receiver.call(current, caller), { nativeHandoff: true });
  release(endpoint);
  await assert.rejects(stale, reason('caller_changed'));
  assert.equal(closed, 0);
  assert.deepEqual(await receiver.call(current, caller), { nativeHandoff: true });
  await receiver.close();
});

test('a take already proving its caller cannot republish a closed receiver', async () => {
  let resumeFirst;
  const first = new Promise(resolve => { resumeFirst = resolve; });
  let proofs = 0;
  const receiver = claudeModReceiver({ resolve: () => proofs++ ? endpoint : first, open: () => assert.fail('receiver reopened') });
  const late = receiver.call(args, context);
  await receiver.call({ ...args, action: 'close' }, context);
  resumeFirst(endpoint);
  await assert.rejects(late, reason('caller_changed'));
});

test('only the Claude host sees the mod tool in MCP discovery; model calls and Codex metadata are rejected', async () => {
  for (const name of ['claude-code', 'codex']) {
    const input = new PassThrough(), output = new PassThrough();
    const replies = new Map();
    let text = '';
    output.on('data', chunk => {
      text += chunk.toString();
      while (text.includes('\n')) {
        const index = text.indexOf('\n');
        const reply = JSON.parse(text.slice(0, index));
        text = text.slice(index + 1);
        replies.set(reply.id, reply);
        output.emit('reply');
      }
    });
    const done = runMcpServer({ input, output, env: { MULTI_AGENT_BRIDGE_LOG: 'off' } });
    const send = (method, params, id) => input.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    try {
      send('initialize', { protocolVersion: '2025-11-25', clientInfo: { name, version: 'test' } }, 1);
      send('notifications/initialized', {});
      send('tools/list', {}, 2);
      send('tools/call', { name: 'claude_mod_inbox', arguments: args }, 3);
      send('tools/call', { name: 'claude_mod_inbox', arguments: args, _meta: { ...context.metadata, 'openai/threadId': 'other' } }, 4);
      while (![2, 3, 4].every(id => replies.has(id))) await once(output, 'reply', { signal: AbortSignal.timeout(3000) });
      assert.equal(replies.get(2).result.tools.some(t => t.name === 'claude_mod_inbox'), name === 'claude-code');
      for (const id of [3, 4]) {
        const reply = replies.get(id);
        if (name === 'claude-code') assert.equal(reply.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
        else assert.equal(reply.error.code, -32602);
      }
    } finally { input.end(); await done; }
  }
});

test('R3-C5#2: hooks/receive.js reconnects before hand_off on !permitsInbox when run.reconnect is true, beating the 30s receiver watchdog', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  function makeHookRuntime({ settings = {}, dispatch }) {
    const hooks = new Map(), timers = [], mcpCalls = [];
    const host = {
      settings,
      connectCount: 0,
      connectAvailable: true,
      liveServer: 'bridge-1',
      deadServers: new Set(),
      mcpCalls,
      timers,
    };
    const $ = {
      plugin: { name: 'multi-agent-bridge' },
      session: { id: async () => endpoint.sessionId },
      env: { get: async () => 'cli' },
      settings: { read: async ({ source }) => host.settings[source ?? 'merged'] },
      clock: {
        after(ms, callback) {
          const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(timer);
          return timer;
        },
      },
      mcp: {
        connect: async name => {
          assert.equal(name, 'multi-agent-bridge');
          host.connectCount++;
          if (!host.connectAvailable) return { isConnected: false, server: null };
          return { isConnected: true, server: host.liveServer };
        },
        call: async (server, tool, callArgs) => {
          assert.equal(tool, 'claude_mod_inbox');
          mcpCalls.push({ server, args: callArgs });
          if (host.deadServers.has(server)) throw new Error(`stale MCP connection: ${server}`);
          return { structuredContent: await dispatch(server, callArgs) };
        },
      },
      prompt: { submit: async () => assert.fail('must not submit prompt when policy holds') },
    };
    register((name, fn) => { hooks.set(name, fn); });
    host.start = () => hooks.get('session.start')($, { isInteractive: true, surface: null }, async () => ({}));
    host.nextTimer = () => timers.find(timer => !timer.cancelled);
    host.tick = async () => {
      const timer = host.nextTimer();
      assert.ok(timer, 'expected a scheduled receiver timer');
      timer.cancel();
      await timer.callback();
    };
    return host;
  }

  // 1. Lost take reply sets run.reconnect=true while run.server still holds dead 'bridge-1',
  //    then policy tightens to 'hold'. On the 15s retry tick, receive.js must reconnect to 'bridge-2'
  //    and send hand_off(unsubmitted: true) immediately — before mod-receiver's 30s watchdog fires
  //    and drops the claimed head item.
  const queue = [{ id: 'one', text: 'first', queued: true }, { id: 'two', text: 'second', queued: true }];
  const forwarded = [];
  let taken = false;
  const receiver = claudeModReceiver({
    resolve: async () => endpoint,
    open: () => ({
      take() { taken = true; return queue[0]; },
      release(id) { assert.equal(id, 'one'); taken = false; return true; },
      async close(pass) {
        for (const item of queue.slice(taken ? 1 : 0)) await pass.forward(item);
      },
    }),
    forward: async (_target, item) => { forwarded.push(item.text); },
  });
  try {
    const h = makeHookRuntime({
      dispatch: async (server, callArgs) => {
        const result = await receiver.call(callArgs, context);
        if (callArgs.action === 'take') {
          // Simulate dropped transport after receiver exposed the claim and armed its 30s watchdog.
          h.deadServers.add(server);
          h.liveServer = 'bridge-2';
          h.settings.local = 'hold';
          throw new Error('simulated dropped MCP connection after take');
        }
        return result;
      },
    });

    await h.start();
    assert.equal(h.nextTimer().ms, 1);
    await h.tick(); // Connects to bridge-1, take succeeds server-side, reply drops -> run.reconnect=true, waits 15s.
    assert.equal(h.connectCount, 1);
    assert.equal(h.nextTimer().ms, 15_000);

    // Advance 15s (before the 30s watchdog). Tick 2 must reconnect to bridge-2 and hand_off immediately.
    t.mock.timers.tick(15_000);
    await h.tick();

    assert.equal(h.connectCount, 2, 'must call connectInbox when !permitsInbox and run.reconnect && run.server');
    assert.deepEqual(
      h.mcpCalls.map(({ server, args: callArgs }) => [server, callArgs.action, callArgs.unsubmitted]),
      [['bridge-1', 'take', undefined], ['bridge-2', 'hand_off', true]],
    );

    // Advance past 30s to confirm no stray watchdog fires after hand_off completed.
    t.mock.timers.tick(20_000);
    await receiver.close();
    assert.deepEqual(forwarded, ['first', 'second'], 'both the unsubmitted claim and follower must be forwarded before the 30s watchdog');
  } finally {
    await receiver.close();
  }

  // 2. When disconnected (run.server === null) and policy already disallows inbox, must NOT call connectInbox.
  {
    const h = makeHookRuntime({
      settings: { local: 'hold' },
      dispatch: async () => assert.fail('must not call MCP when disconnected and policy holds'),
    });
    await h.start();
    await h.tick();
    assert.equal(h.connectCount, 0);
    assert.equal(h.mcpCalls.length, 0);
  }

  // 3. When reconnect fails (isConnected: false) under !permitsInbox + run.reconnect + run.server,
  //    must NOT attempt closeInbox on the dead server handle and must succeed once connect recovers.
  {
    const h = makeHookRuntime({
      dispatch: async (server, callArgs) => {
        if (callArgs.action === 'take') {
          h.deadServers.add(server);
          h.liveServer = 'bridge-2';
          h.connectAvailable = false;
          h.settings.local = 'hold';
          throw new Error('simulated dropped MCP connection');
        }
        return {};
      },
    });
    await h.start();
    await h.tick(); // Connects to bridge-1, fails take -> run.reconnect=true.
    await h.tick(); // Policy holds, reconnect returns isConnected:false -> skips dead bridge-1.
    assert.equal(h.connectCount, 2);
    assert.deepEqual(h.mcpCalls.map(({ server, args: callArgs }) => [server, callArgs.action]), [['bridge-1', 'take']]);

    h.connectAvailable = true;
    await h.tick(); // Reconnect succeeds with bridge-2 -> sends hand_off on bridge-2.
    assert.equal(h.connectCount, 3);
    assert.deepEqual(
      h.mcpCalls.map(({ server, args: callArgs }) => [server, callArgs.action, callArgs.unsubmitted]),
      [['bridge-1', 'take', undefined], ['bridge-2', 'hand_off', true]],
    );
  }
});

test('R7#4: settle, release, and abandon renew the 40 s inbox lease alongside watch(current)', async t => {
  for (const action of ['release', 'settle', 'abandon']) {
    const stateDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mod-recv-')));
    const liveEndpoint = {
      pid: process.pid,
      sessionId: randomUUID(),
      procStart: '12345',
      pidDomain: 'local',
      entrypoint: 'cli',
      socketPath: '/private/inbox',
      token: randomBytes(16).toString('hex'),
    };
    const inbox = createClaudeModInbox(stateDir, liveEndpoint);
    let now = performance.now();
    const nowMock = t.mock.method(performance, 'now', () => now);
    const receiver = claudeModReceiver({
      resolve: async () => liveEndpoint,
      open: () => inbox,
    });
    const callArgs = { action: 'take', instance: randomUUID(), session_id: liveEndpoint.sessionId };
    const callCtx = {
      callerSessionId: liveEndpoint.sessionId,
      signal: new AbortController().signal,
      metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' },
    };
    const send = message => sendToClaudeMod({ stateDir, endpoint: liveEndpoint, message, verify: async () => {} });
    try {
      await inbox.ready();
      assert.equal((await send(`initial-${action}`)).status, 'queued');
      const claimed = await receiver.call(callArgs, callCtx);
      assert.equal(claimed.text, `initial-${action}`);

      // Advance 25 s (still inside 30 s watch and 40 s lease), then dispose the claim.
      now += 25_000;
      await receiver.call(
        { ...callArgs, action, id: claimed.id, ...(action === 'settle' ? { accepted: true } : {}) },
        callCtx,
      );

      // Advance another 25 s (50 s since take -> past the initial 40 s lease, still inside the renewed lease and 30 s watch).
      now += 25_000;
      const followUp = await send(`after-${action}`);
      assert.deepEqual(
        followUp,
        { status: 'queued', method: 'claude_mod', acknowledged: true },
        `${action} must renew the 40 s inbox lease so senders are still queued while watch is active`,
      );
    } finally {
      await receiver.close();
      await inbox.close();
      nowMock.mock.restore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test('R9 [C9 P1-4]: cancelled take while inbox ready() is blocked in yieldPrevious releases current.taking immediately', async t => {
  const https = (await import('node:https')).default;
  const stateDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mod-recv-r9-')));
  const liveEndpoint = {
    pid: process.pid,
    sessionId: randomUUID(),
    procStart: '12345',
    pidDomain: 'local',
    entrypoint: 'cli',
    socketPath: '/private/inbox',
    token: randomBytes(16).toString('hex'),
  };
  const inboxDir = path.join(stateDir, 'claude-mod-inbox');
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  const priorGen = randomUUID();
  const key = Buffer.from(liveEndpoint.token, 'hex');
  const windowHeader = Buffer.from(JSON.stringify([
    liveEndpoint.pid, liveEndpoint.sessionId, liveEndpoint.procStart, liveEndpoint.pidDomain,
  ])).toString('base64url');
  let onYield;
  let releaseYield;
  const yieldHit = new Promise(resolve => { onYield = resolve; });
  const sockets = new Set();
  const priorServer = https.createServer({
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'PSK-AES128-GCM-SHA256',
    pskCallback: (_sock, id) => (id === priorGen ? key : null),
  }, (_req, res) => {
    onYield();
    releaseYield = () => { res.writeHead(204, { 'Content-Length': 0, Connection: 'close' }); res.end(); };
  });
  priorServer.on('connection', s => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
  await new Promise(resolve => priorServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(inboxDir, `${liveEndpoint.pid}.json`), JSON.stringify({
    pid: liveEndpoint.pid,
    owner: process.pid,
    window: windowHeader,
    generation: priorGen,
    port: priorServer.address().port,
  }));

  const inbox = createClaudeModInbox(stateDir, liveEndpoint);
  const receiver = claudeModReceiver({
    resolve: async () => liveEndpoint,
    open: () => inbox,
  });
  const callArgs = { action: 'take', instance: randomUUID(), session_id: liveEndpoint.sessionId };
  const baseCtx = { callerSessionId: liveEndpoint.sessionId, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
  try {
    const ac1 = new AbortController();
    const firstTake = receiver.call(callArgs, { ...baseCtx, signal: ac1.signal });
    await yieldHit;
    const t0 = performance.now();
    ac1.abort();
    await assert.rejects(firstTake, { code: 'ABORT_ERR' });
    assert.ok(performance.now() - t0 < 1500, 'cancelled take must immediately unwind current.taking');

    // Now let the prior server yield; a follow-up take must NOT hit target_busy!
    releaseYield();
    const ac2 = new AbortController();
    const secondTake = receiver.call(callArgs, { ...baseCtx, signal: ac2.signal });
    await inbox.ready();
    assert.equal((await sendToClaudeMod({ stateDir, endpoint: liveEndpoint, message: 'after cancel', verify: async () => {} })).status, 'queued');
    const claimed = await secondTake;
    assert.equal(claimed.text, 'after cancel');
  } finally {
    await receiver.close();
    await inbox.close();
    for (const s of sockets) s.destroy();
    priorServer.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('R11 [C6 P1-1]: /clear (A -> B) -> discard(A) -> /resume A retires stale binding without access_denied lockout or resurrecting discarded messages', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const discardCaller of ['B', 'A']) {
    const endpointA = { ...endpoint, sessionId: randomUUID() };
    const endpointB = { ...endpoint, sessionId: randomUUID() };
    let current = endpointA;
    const forwarded = [];
    const opened = [];

    const receiver = claudeModReceiver({
      resolve: async () => current,
      forward: async (target, item) => { forwarded.push([target.sessionId, item.text]); },
      open: ep => {
        const queue = opened.length === 0
          ? [
              { id: 'discarded-claimed', text: 'must not resurrect claimed', queued: true },
              { id: 'discarded-queued', text: 'must not resurrect queued', queued: true },
            ]
          : [];
        const record = { sessionId: ep.sessionId, queue, closed: 0, closedWithPass: null };
        opened.push(record);
        return {
          take() {
            const head = queue.find(item => !item.taken);
            if (!head) return null;
            head.taken = true;
            return { id: head.id, text: head.text, queued: head.queued };
          },
          renew() {},
          settle(id, accepted) {
            const idx = queue.findIndex(item => item.id === id && item.taken);
            if (idx < 0 || typeof accepted !== 'boolean') return false;
            queue.splice(idx, 1);
            return true;
          },
          release(id) {
            const head = queue[0];
            if (!head?.taken || head.id !== id) return false;
            head.taken = false;
            return true;
          },
          async close(pass) {
            record.closed++;
            record.closedWithPass = Boolean(pass);
            if (pass?.forward) {
              for (const item of queue.splice(0)) {
                if (!item.taken) await pass.forward({ text: item.text });
              }
            } else {
              queue.length = 0;
            }
          },
        };
      },
    });

    const instA1 = randomUUID();
    const instA2 = randomUUID();
    const ctxA = { ...context, callerSessionId: endpointA.sessionId };
    const ctxDiscard = { ...context, callerSessionId: discardCaller === 'B' ? endpointB.sessionId : endpointA.sessionId };
    try {
      // 1. Session A binds with instA1 and takes its head message while a second waits in its queue.
      const first = await receiver.call({ action: 'take', session_id: endpointA.sessionId, instance: instA1 }, ctxA);
      assert.equal(first.id, 'discarded-claimed');
      assert.equal(opened.length, 1);

      // 2. /clear switches the live Claude window from Session A to Session B.
      current = endpointB;

      // 3. Retiring Session A hook calls discard(A): must retire stale binding A (no handoff) and throw caller_changed.
      await assert.rejects(
        receiver.call({ action: 'discard', session_id: endpointA.sessionId, instance: instA1 }, ctxDiscard),
        reason('caller_changed'),
      );
      assert.equal(opened[0].closed, 1, 'discard(A) after /clear must retire stale binding A');
      assert.equal(opened[0].closedWithPass, false, 'stale binding A must retire without native handoff');
      assert.deepEqual(forwarded, [], 'discarded messages must never be forwarded');

      // 4. /resume A returns immediately to Session A with a new mod instance (before Session B ever polled).
      current = endpointA;
      const immediate = await receiver.call({ action: 'take', session_id: endpointA.sessionId, instance: instA2 }, ctxA);
      assert.deepEqual(immediate, { nativeHandoff: true }, 'resumed Session A must never hit access_denied lockout');
      await new Promise(resolve => setImmediate(resolve));
      if (opened.length < 2) {
        const bound = await receiver.call({ action: 'take', session_id: endpointA.sessionId, instance: instA2 }, ctxA);
        assert.deepEqual(bound, { nativeHandoff: true }, 'resumed Session A must not resurrect discarded messages');
      }
      assert.equal(opened.length, 2, 'resumed Session A must open a fresh inbox');

      // 5. A new message arriving after /resume A is delivered cleanly; discarded items stay gone even after 30s idle timer.
      opened[1].queue.push({ id: 'fresh-after-resume', text: 'new message for resumed A', queued: true });
      const fresh = await receiver.call({ action: 'take', session_id: endpointA.sessionId, instance: instA2 }, ctxA);
      assert.equal(fresh.id, 'fresh-after-resume');
      assert.equal(fresh.text, 'new message for resumed A');
      await receiver.call({ action: 'settle', session_id: endpointA.sessionId, instance: instA2, id: 'fresh-after-resume', accepted: true }, ctxA);

      t.mock.timers.tick(35_000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened[0].closed, 1, 'retired binding A watchdog must remain cancelled');
      assert.deepEqual(forwarded, [], 'explicitly discarded messages must never be resurrected');
    } finally {
      await receiver.close();
    }
  }
});
