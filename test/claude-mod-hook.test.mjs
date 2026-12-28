import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../hooks/receive.js';
import { claudeModReceiver } from '../lib/providers/claude/mod-receiver.mjs';

function runtime({ enabled, entrypoint = 'cli', settings = {} } = {}) {
  const hooks = new Map(), timers = [], calls = [], prompts = [];
  const host = { id: 'first', item: {}, settings, hooks, calls, timers, prompts };
  const $ = {
    plugin: { name: 'multi-agent-bridge' },
    session: { id: async () => host.readId ? host.readId() : host.id },
    env: { get: async () => entrypoint },
    settings: { read: async ({ key, source }) => {
      assert.equal(key, 'crossSessionInbound');
      return host.readSetting ? host.readSetting(source) : host.settings[source ?? 'merged'];
    } },
    clock: { after(ms, callback) {
      const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(timer);
      return timer;
    } },
    mcp: {
      connect: async name => {
        assert.equal(name, 'multi-agent-bridge');
        return { isConnected: true, server: 'own-bridge' };
      },
      call: async (server, tool, args) => {
        assert.equal(tool, 'claude_mod_inbox');
        assert.equal(server, 'own-bridge');
        calls.push(args);
        if (host.dispatch) return { structuredContent: await host.dispatch(args) };
        if (args.action === 'close' || args.action === 'discard') await host.close?.();
        if (args.action === 'abandon') await host.abandon?.();
        const value = args.action === 'take' ? await (host.take?.() ?? host.item) : {};
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      }
    },
    // Claude skips a mod's own hooks for the prompt it submits.
    prompt: { submit: async args => {
      prompts.push(args);
      return host.submit ? host.submit(args) : { text: args.text };
    } }
  };
  register((name, fn) => { hooks.set(name, fn); }, enabled === undefined ? {} : { receivePeerMessages: enabled });
  host.emit = async (name, event, next = async () => ({})) => {
    const hook = hooks.get(name);
    return hook ? hook($, event, next) : next(event);
  };
  host.start = () => host.emit('session.start', { isInteractive: entrypoint === 'cli', surface: null });
  host.tick = async () => {
    const timer = timers.find(t => !t.cancelled);
    assert.ok(timer, 'expected a scheduled receiver');
    timer.cancel();
    await timer.callback();
  };
  return host;
}

test('starts by default on interactive recipients and respects an explicit opt-out', async () => {
  assert.equal(runtime({ enabled: false }).hooks.size, 0);
  const sdk = runtime({ entrypoint: 'sdk-cli' });
  await sdk.start();
  assert.equal(sdk.timers.length, 0);
  const desktop = runtime({ entrypoint: 'claude-desktop-3p' });
  await desktop.start();
  await desktop.tick();
  assert.equal(desktop.calls[0].action, 'take');
  await sdk.emit('session.attach', { surface: 'desktop' });
  assert.equal(sdk.timers.length, 1);
});

test('submits one attributed message into a working turn, retaining the exact receiver and instance for settlement', async () => {
  const h = runtime();
  h.item = { id: 'delivery', text: 'peer text' };
  await h.start();
  assert.equal(h.calls.length, 0, 'startup does not await the receiver long poll');
  await h.tick();
  assert.deepEqual(h.prompts, [{ text: 'peer text', wait: false }]);
  assert.equal(h.hooks.has('prompt.submit'), false, 'Claude never runs this mod’s hooks on its own prompt');
  const [take, settle] = h.calls;
  assert.equal(take.session_id, 'first');
  assert.match(take.instance, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.deepEqual(settle, { ...take, action: 'settle', id: 'delivery', accepted: true });
});

test('a held submission renews its receiver until Claude takes the prompt, then settles after the last renewal', async () => {
  const h = runtime();
  let release, enter, renewals = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  h.submit = args => new Promise(resolve => { release = () => resolve({ text: args.text }); enter(); });
  h.dispatch = args => {
    if (args.action === 'renew' && ++renewals === 2) throw new Error('lost renewal');
    return args.action === 'take' ? { id: 'held', text: 'waits for the next step', recoverable: true, nativeHandoff: true } : {};
  };
  await h.start();
  const submitting = h.tick();
  await entered;
  for (let i = 0; i < 3; i++) await h.tick(); // Each renewal timer, including one whose reply is lost.
  release();
  await submitting;
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'renew', 'renew', 'renew', 'settle']);
  assert.ok(h.calls.every(c => c.instance === h.calls[0].instance && c.session_id === 'first'));
  assert.equal(h.timers.filter(t => !t.cancelled).length, 1, 'only the next poll remains scheduled');
});

test('honors native inbound precedence and treats malformed settings as a hold', async () => {
  for (const [settings, expected] of [
    [{}, true], [{ project: 'accept' }, true], [{ policy: 'accept', user: 'hold' }, true],
    [{ flag: 'refuse', user: 'accept' }, false], [{ user: 'accept', local: 'hold' }, false],
    [{ project: 'refuse' }, false], [{ policy: 'accept', user: 'typo' }, false],
    [{ policy: null }, false], [{ local: '' }, false],
    [{ merged: 'hold' }, false], [{ merged: 'typo', policy: 'accept' }, false],
    [{ merged: 'accept', project: 'refuse' }, false],
  ]) {
    const h = runtime({ settings });
    await h.start();
    await h.tick();
    assert.equal(h.calls.some(c => c.action === 'take'), expected, JSON.stringify(settings));
  }
});

test('a chat switch during the final settings read blocks submission before session.load arrives', async () => {
  const h = runtime();
  h.take = () => {
    h.readSetting = source => { if (source === 'local') h.id = 'second'; };
    return { id: 'old', text: 'first only', recoverable: true, nativeHandoff: true };
  };
  await h.start();
  await h.tick();
  assert.equal(h.id, 'second');
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.calls.map(c => [c.action, c.session_id]), [
    ['take', 'first'], ['settle', 'first'], ['discard', 'first'],
  ]);
  assert.equal(h.calls[1].accepted, false);
});

test('a policy tightened during the poll hands the unseen claim and the queue to the native inbox', async () => {
  const h = runtime();
  h.take = () => {
    h.settings.local = 'hold';
    return { id: 'delivery', text: 'waiting message', recoverable: true, nativeHandoff: true };
  };
  await h.start();
  await h.tick();
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.calls.map(c => [c.action, c.id]), [['take', undefined], ['hand_off', 'delivery']]);
});

test('an interrupted chat keeps the message at the head and offers it again every 15 seconds', async () => {
  const h = runtime();
  const queue = [{ id: 'first', text: 'peer text' }, { id: 'second', text: 'next' }];
  const refusals = ['the session was stopped and nobody has sent input since', 'the prompt was removed from the queue before it ran'];
  h.dispatch = args => {
    if (args.action === 'take') return queue.length ? { ...queue[0], recoverable: true, nativeHandoff: true } : {};
    if (args.action === 'settle') queue.shift();
    return {};
  };
  h.submit = args => refusals.length ? { drop: refusals.shift() } : { text: args.text };
  await h.start();
  for (let i = 0; i < 4; i++) await h.tick();
  assert.deepEqual(h.calls.map(c => [c.action, c.id]), [['take', undefined], ['release', 'first'], ['take', undefined],
    ['release', 'first'], ['take', undefined], ['settle', 'first'], ['take', undefined], ['settle', 'second']]);
  assert.deepEqual(h.prompts.map(p => p.text), ['peer text', 'peer text', 'peer text', 'next']);
  assert.deepEqual(h.timers.filter(t => t.ms !== 8_000).map(t => t.ms), [1, 15_000, 15_000, 100, 100]);
});

test('a drop for another reason settles as refused; uncertain prompts release only their own claim', async () => {
  for (const [submit, expected] of [
    [() => ({ drop: 'blocked by another mod' }), false],
    [() => { throw new Error('lost response'); }, undefined],
    [() => ({}), undefined], [() => ({ text: 'accepted?', drop: 'refused?' }), undefined],
  ]) {
    const h = runtime();
    h.item = { id: 'delivery', text: 'peer context' };
    h.submit = submit;
    await h.start();
    await h.tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.calls.find(c => c.action === 'settle')?.accepted, expected);
    if (expected === undefined) {
      assert.deepEqual(h.calls.map(c => c.action), ['take', 'abandon']);
      assert.equal(h.calls[1].id, 'delivery');
      h.item = { id: 'next', text: 'next queued message' };
      h.submit = null;
      await h.tick();
      assert.equal(h.calls.at(-1).action, 'settle');
      assert.equal(h.calls.at(-1).id, 'next');
      assert.deepEqual(h.prompts.map(p => p.text), ['peer context', 'next queued message']);
    }
  }
});

test('a legacy MCP server without abandon closes an unclear claim without resubmitting', async () => {
  const h = runtime();
  h.item = { id: 'legacy', text: 'once' };
  h.submit = () => { throw new Error('lost submission result'); };
  h.abandon = () => { throw new Error('unsupported action'); };
  await h.start();
  await h.tick();
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'abandon', 'close']);
  assert.deepEqual(h.prompts.map(p => p.text), ['once']);
});

test('a policy change on a 1.2.1 receiver can close and resume polling after accept', async () => {
  for (const claimed of [false, true]) {
    const h = runtime();
    let first = true;
    const unsupported = [];
    h.dispatch = args => {
      if (!['take', 'settle', 'close'].includes(args.action)) {
        unsupported.push(args.action);
        throw new Error('Unsupported action in released MCP schema');
      }
      if (args.action !== 'take') return {};
      if (!first) return { id: 'later', text: 'after accept' };
      first = false;
      h.settings.local = 'hold';
      return claimed ? { id: 'unseen', text: 'held' } : {};
    };
    await h.start();
    await h.tick();
    await h.tick();
    assert.deepEqual(h.prompts, []);
    assert.equal(h.calls.at(-1).action, 'close');
    assert.deepEqual(h.calls.filter(c => c.action === 'settle').map(c => [c.id, c.accepted]),
      claimed ? [['unseen', false]] : []);
    delete h.settings.local;
    await h.tick();
    assert.deepEqual(h.prompts.map(p => p.text), ['after accept']);
    assert.deepEqual(unsupported, []);
  }
});

test('a failed settings read before prompt submission preserves the claim for a later policy hand-off', async () => {
  const h = runtime();
  let taken = false;
  h.take = () => {
    taken = true;
    return { id: 'unseen', text: 'first', recoverable: true, nativeHandoff: true };
  };
  h.readSetting = source => {
    if (taken && source === 'local' && h.settings.local === undefined) {
      h.settings.local = 'hold';
      throw new Error('Temporary settings read failure');
    }
    return h.settings[source ?? 'merged'];
  };
  await h.start();
  await h.tick();
  await h.tick();
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.calls.map(c => [c.action, c.id]), [['take', undefined], ['hand_off', 'unseen']]);
});

test('a policy change after a lost take reply forwards the outstanding claim before its followers', async () => {
  const h = runtime();
  const queue = [{ id: 'one', text: 'first', queued: true }, { id: 'two', text: 'second', queued: true }];
  const forwarded = [];
  let taken = false;
  const receiver = claudeModReceiver({
    resolve: async () => ({ sessionId: h.id, entrypoint: 'cli' }),
    open: () => ({
      take() { taken = true; return queue[0]; },
      release(id) { assert.equal(id, 'one'); taken = false; return true; },
      async close(pass) { for (const item of queue.slice(taken ? 1 : 0)) await pass.forward(item); },
    }),
    forward: async (_target, item) => { forwarded.push(item.text); },
  });
  h.dispatch = async args => {
    const response = await receiver.call(args, { callerSessionId: h.id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } });
    if (args.action === 'take') {
      h.settings.local = 'hold';
      throw new Error('Lost take reply');
    }
    return response;
  };
  try {
    await h.start();
    await h.tick();
    await h.tick();
    await receiver.close();
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(forwarded, ['first', 'second']);
  } finally { await receiver.close(); }
});

test('a policy hand-off includes the stopped prompt if its release request was lost', async () => {
  const h = runtime();
  h.submit = () => ({ drop: 'the session was stopped and nobody has sent input since' });
  h.dispatch = args => {
    if (args.action === 'take') return { id: 'stopped', text: 'first', recoverable: true, nativeHandoff: true };
    if (args.action === 'release') {
      h.settings.local = 'hold';
      throw new Error('Lost request before release');
    }
    return {};
  };
  await h.start();
  await h.tick();
  await h.tick();
  assert.deepEqual(h.prompts.map(p => p.text), ['first']);
  assert.deepEqual(h.calls.map(c => [c.action, c.id]),
    [['take', undefined], ['release', 'stopped'], ['hand_off', 'stopped']]);
});

test('lost take and settlement replies recover the same claim without losing or repeating either queued prompt', async () => {
  for (const ambiguousPrompt of [false, true]) {
    const h = runtime();
    const items = [{ id: 'one', text: 'first' }, { id: 'two', text: 'second' }];
    const completed = [];
    const receiver = claudeModReceiver({ resolve: async () => ({ sessionId: h.id, entrypoint: 'cli' }), open: () => ({
      take: () => items.shift(), hasPending: () => items.length > 0, renew() {}, close() {},
      settle(id, ok) { assert.equal(ok, true); completed.push(['settle', id]); return true; },
      abandon(id) { completed.push(['abandon', id]); return true; },
    }) });
    const context = { callerSessionId: h.id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
    const finish = ambiguousPrompt ? 'abandon' : 'settle';
    const faults = ['before take', 'after take', 'before ' + finish, 'after ' + finish];
    function interrupt(point) {
      if (faults[0] === point) { faults.shift(); throw new Error('simulated MCP disconnect'); }
    }
    h.dispatch = async args => {
      interrupt('before ' + args.action);
      const result = await receiver.call(args, context);
      interrupt('after ' + args.action);
      return result;
    };
    h.submit = ({ text }) => {
      if (ambiguousPrompt && text === 'first') throw new Error('Claude may have accepted the prompt');
      return { text };
    };
    await h.start();
    try {
      for (let i = 0; i < 10 && completed.length < 2; i++) await h.tick();
      assert.deepEqual(faults, []);
      assert.deepEqual(h.prompts.map(p => p.text), ['first', 'second']);
      assert.deepEqual(completed, [[finish, 'one'], ['settle', 'two']]);
      assert.equal(h.calls.some(c => c.action === 'close'), false);
    } finally { await receiver.close(); }
  }
});

test('a policy hand-off that loses its request is retried before a re-enabled hook can read the old claim', async () => {
  const h = runtime();
  let closed = false, closeCalls = 0;
  h.dispatch = args => {
    if (args.action === 'take') return closed ? {} : { id: 'one', text: 'first', recoverable: true, nativeHandoff: true };
    if (args.action === 'settle') {
      h.settings.local = 'hold';
      throw new Error('lost settlement request');
    }
    if (++closeCalls === 1) throw new Error('lost close request');
    closed = true;
    return {};
  };
  await h.start();
  await h.tick(); // Claude received the item; the receiver still owns that claim.
  await h.tick(); // Explicit hold; the first close is lost.
  delete h.settings.local;
  await h.tick(); // Confirm the close before the policy change can resume consumption.
  await h.tick();
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'settle', 'hand_off', 'hand_off', 'take']);
  assert.equal(h.calls[3].id, undefined, 'Claude saw the claim, so the hand-off names none');
  assert.deepEqual(h.prompts.map(p => p.text), ['first']);
});

test('ending a chat during the pre-poll identity read does not wait on cleanup or revive the poll', async () => {
  const h = runtime();
  await h.start();
  let resolving, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  h.readId = () => new Promise(resolve => { resolving = resolve; entered(); });
  const polling = h.tick();
  await reading;
  let finishClose, forwarded = false;
  h.close = () => new Promise(resolve => { finishClose = resolve; });
  const ending = h.emit('session.end', { sessionId: h.id }, () => { forwarded = true; });
  try { assert.equal(forwarded, true); }
  finally { finishClose(); resolving(h.id); await Promise.all([ending, polling]); }
  assert.deepEqual(h.calls.map(c => c.action), ['discard']);
  assert.ok(h.timers.every(t => t.cancelled));
});

test('a replacement receiver waits out a stopped generation’s pending submission and never settles its claim', async () => {
  const h = runtime();
  let release, enter;
  const waiting = new Promise(resolve => { enter = resolve; });
  h.submit = args => new Promise(resolve => { release = () => resolve({ text: args.text }); enter(); });
  h.item = { id: 'old', text: 'handed to Claude before the chat changed' };
  await h.start();
  const old = h.tick();
  await waiting;
  await h.emit('session.end', { sessionId: h.id });
  await h.emit('session.load', {});
  await h.tick();
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'close'], 'no poll overlaps the pending submission');
  release();
  await old;
  assert.equal(h.calls.some(c => c.action === 'settle'), false, 'the sender sees a disconnect, not a receipt');
  h.submit = null;
  h.item = { id: 'new', text: 'new instance only' };
  await h.tick();
  assert.equal(h.prompts.length, 2);
  assert.equal(h.calls.at(-1).id, 'new');
  assert.notEqual(h.calls.at(-1).instance, h.calls[0].instance);
});

test('a clear during a poll cannot deliver into the newly loaded chat', async () => {
  const h = runtime();
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  h.take = () => new Promise(resolve => { release = resolve; entered(); });
  await h.start();
  const first = h.tick();
  await waiting;
  const old = h.calls[0];
  await h.emit('session.end', { sessionId: 'first', reason: 'clear' });
  h.id = 'second';
  await h.emit('session.load', {});
  release({ id: 'old', text: 'old conversation only' });
  await first;
  assert.deepEqual(h.prompts, []);
  h.take = () => ({});
  await h.tick();
  const replacement = h.calls.filter(c => c.action === 'take').at(-1);
  assert.equal(replacement.session_id, 'second');
  assert.notEqual(replacement.instance, old.instance);
});

test('R9 [C9 P1-1]: definitive claim refusal during disposition closes inbox and rotates instance instead of livelocking', async () => {
  for (const refusalReason of ['invalid_argument', 'delivery_unconfirmed', 'access_denied']) {
    // Wire MCP isError response so callInbox extracts error.reason just like production.
    const hooks = new Map(), timers = [], calls = [], prompts = [];
    let phase = 0;
    const $ = {
      plugin: { name: 'multi-agent-bridge' },
      session: { id: async () => 'sess-1' },
      env: { get: async () => 'cli' },
      settings: { read: async () => undefined },
      clock: {
        after(ms, callback) {
          const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(timer);
          return timer;
        },
      },
      mcp: {
        connect: async () => ({ isConnected: true, server: 'own-bridge' }),
        call: async (_server, _tool, args) => {
          calls.push(args);
          if (args.action === 'take') {
            if (phase === 0) {
              phase = 1;
              return { structuredContent: { id: 'stuck', text: 'first prompt', recoverable: true, nativeHandoff: true } };
            }
            return { structuredContent: { id: 'recovered', text: 'second prompt', recoverable: true, nativeHandoff: true } };
          }
          if (args.action === 'settle' && args.id === 'stuck') {
            return {
              isError: true,
              _meta: { 'multi-agent-bridge/outcome': { outcome: { reason: refusalReason } } },
              content: [{ type: 'text', text: refusalReason }],
            };
          }
          return { structuredContent: {} };
        },
      },
      prompt: {
        submit: async args => {
          prompts.push(args);
          return { text: args.text };
        },
      },
    };
    register((name, fn) => hooks.set(name, fn));
    await hooks.get('session.start')($, { isInteractive: true, surface: null }, async () => ({}));
    const tick = async () => {
      const timer = timers.find(t => !t.cancelled);
      assert.ok(timer, 'expected scheduled timer');
      timer.cancel();
      await timer.callback();
    };

    await tick(); // take -> submit -> settle throws refusalReason -> closeInbox(hand_off) -> rotates instance!
    await tick(); // takes 'recovered' on new instance and settles cleanly!
    assert.deepEqual(
      calls.map(c => [c.action, c.id]),
      [['take', undefined], ['settle', 'stuck'], ['hand_off', undefined], ['take', undefined], ['settle', 'recovered']],
      `reason=${refusalReason} must hand off inbox and recover instead of retrying rejected settle forever`,
    );
    assert.notEqual(calls[3].instance, calls[0].instance, 'instance must rotate after closeInbox');
    assert.deepEqual(prompts.map(p => p.text), ['first prompt', 'second prompt']);
  }

  // Transient error without a definitive reason still retries the exact disposition without closing inbox.
  {
    const hooks = new Map(), timers = [], calls = [], prompts = [];
    let settleAttempts = 0;
    const $ = {
      plugin: { name: 'multi-agent-bridge' },
      session: { id: async () => 'sess-2' },
      env: { get: async () => 'cli' },
      settings: { read: async () => undefined },
      clock: {
        after(ms, callback) {
          const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(timer);
          return timer;
        },
      },
      mcp: {
        connect: async () => ({ isConnected: true, server: 'own-bridge' }),
        call: async (_server, _tool, args) => {
          calls.push(args);
          if (args.action === 'take') return { structuredContent: { id: 'retry-me', text: 'once', recoverable: true, nativeHandoff: true } };
          if (args.action === 'settle' && ++settleAttempts === 1) {
            return {
              isError: true,
              _meta: { 'multi-agent-bridge/outcome': { outcome: { reason: 'caller_unverified' } } },
              content: [{ type: 'text', text: 'transient' }],
            };
          }
          return { structuredContent: {} };
        },
      },
      prompt: {
        submit: async args => {
          prompts.push(args);
          return { text: args.text };
        },
      },
    };
    register((name, fn) => hooks.set(name, fn));
    await hooks.get('session.start')($, { isInteractive: true, surface: null }, async () => ({}));
    const tick = async () => {
      const timer = timers.find(t => !t.cancelled);
      assert.ok(timer);
      timer.cancel();
      await timer.callback();
    };
    await tick();
    await tick();
    assert.deepEqual(calls.map(c => c.action), ['take', 'settle', 'settle']);
    assert.equal(calls[2].instance, calls[0].instance);
    assert.deepEqual(prompts.map(p => p.text), ['once']);
  }
});

test('R9 [C9 P2-2]: renewWhileSubmitting never re-arms 8s renewal timers after stop() and cleans up safely when submit finishes', async () => {
  const h = runtime();
  let releaseSubmit, enterSubmit;
  const entered = new Promise(resolve => { enterSubmit = resolve; });
  h.submit = args => new Promise(resolve => {
    releaseSubmit = () => resolve({ text: args.text });
    enterSubmit();
  });
  h.dispatch = args => args.action === 'take'
    ? { id: 'held-stop', text: 'long turn', recoverable: true, nativeHandoff: true }
    : {};

  await h.start();
  const submitting = h.tick();
  await entered;

  // One 8s renewal timer is armed while prompt.submit is in flight.
  const renewTimersBefore = h.timers.filter(t => t.ms === 8_000 && !t.cancelled);
  assert.equal(renewTimersBefore.length, 1);

  // Stop the run (session.end) while submit is still pending.
  await h.emit('session.end', { sessionId: h.id });

  // Fire the already-armed 8s renewal timer: must NOT call renew and must NOT re-arm another 8s timer!
  renewTimersBefore[0].cancel();
  await renewTimersBefore[0].callback();
  assert.equal(h.calls.some(c => c.action === 'renew'), false, 'stopped run must not send renew');
  assert.equal(
    h.timers.filter(t => t.ms === 8_000 && !t.cancelled).length,
    0,
    'stopped run must never re-arm 8s renewal timer',
  );

  // When prompt.submit finally resolves, stopRenewing() calls timer?.cancel() safely without throwing TypeError.
  releaseSubmit();
  await submitting;
  assert.ok(h.timers.every(t => t.cancelled), 'no active timers may remain after stopped submission unwinds');
});

test('R10 [C5 P1-1]: definitive claim refusal hands off untaken 202-accepted followers in FIFO order without replaying the submitted claim', async () => {
  const hooks = new Map(), timers = [], calls = [], prompts = [], forwarded = [];
  const queue = [
    { id: 'first', text: 'submitted once', queued: true, taken: false },
    { id: 'second', text: 'follower one', queued: true, taken: false },
    { id: 'third', text: 'follower two', queued: true, taken: false },
  ];
  let openCount = 0;
  const receiver = claudeModReceiver({
    resolve: async () => ({ sessionId: 'sess-r10-p1', entrypoint: 'cli' }),
    open: () => {
      const generation = ++openCount;
      return {
        take() {
          if (generation > 1) return null;
          const head = queue.find(item => !item.taken);
          if (!head) return null;
          head.taken = true;
          return { id: head.id, text: head.text, queued: head.queued };
        },
        renew() {},
        settle() { return false; }, // Triggers delivery_unconfirmed on receiver.
        async close(pass) {
          if (!pass?.forward) return;
          for (const item of queue.splice(0)) {
            if (item.taken && (pass.exposedId === undefined || pass.exposedId === item.id)) continue;
            await pass.forward({ text: item.text });
          }
        },
      };
    },
    forward: async (_target, item) => { forwarded.push(item.text); },
  });
  const $ = {
    plugin: { name: 'multi-agent-bridge' },
    session: { id: async () => 'sess-r10-p1' },
    env: { get: async () => 'cli' },
    settings: { read: async () => undefined },
    clock: {
      after(ms, callback) {
        const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
        timers.push(timer);
        return timer;
      },
    },
    mcp: {
      connect: async () => ({ isConnected: true, server: 'own-bridge' }),
      call: async (_server, _tool, args) => {
        calls.push(args);
        try {
          const result = await receiver.call(args, {
            callerSessionId: 'sess-r10-p1',
            metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' },
          });
          return { structuredContent: result };
        } catch (error) {
          return {
            isError: true,
            _meta: { 'multi-agent-bridge/outcome': { outcome: { reason: error.reason } } },
            content: [{ type: 'text', text: error.message }],
          };
        }
      },
    },
    prompt: {
      submit: async args => {
        prompts.push(args.text);
        return { text: args.text };
      },
    },
  };
  try {
    register((name, fn) => hooks.set(name, fn));
    await hooks.get('session.start')($, { isInteractive: true, surface: null }, async () => ({}));
    const tick = async () => {
      const timer = timers.find(t => !t.cancelled);
      assert.ok(timer);
      timer.cancel();
      await timer.callback();
    };
    await tick(); // take('first') -> submit -> settle fails delivery_unconfirmed -> hand_off -> forwards followers!
    await new Promise(setImmediate);
    await tick(); // Fresh instance polls cleanly.
    assert.deepEqual(prompts, ['submitted once']);
    assert.deepEqual(forwarded, ['follower one', 'follower two'], 'untaken followers must be handed off in FIFO order without replaying submitted head');
    assert.deepEqual(calls.map(c => [c.action, c.id]), [
      ['take', undefined],
      ['settle', 'first'],
      ['hand_off', undefined],
      ['take', undefined],
    ]);
    assert.notEqual(calls[3].instance, calls[0].instance);
  } finally {
    await receiver.close();
  }
});

test('R10 [C5 P1-2]: clearing stale unsubmittedId before awaitingTake lets policy hand_off forward a newly claimed item whose take reply was lost', async () => {
  const h = runtime();
  const queue = [
    { id: 'fresh', text: 'newly claimed message', queued: true },
    { id: 'follower', text: 'queued behind fresh', queued: true },
  ];
  const forwarded = [];
  let taken = false;
  const receiver = claudeModReceiver({
    resolve: async () => ({ sessionId: h.id, entrypoint: 'cli' }),
    open: () => ({
      take() { taken = true; return queue[0]; },
      release(id) { assert.equal(id, 'fresh'); taken = false; return true; },
      async close(pass) { for (const item of queue.slice(taken ? 1 : 0)) await pass.forward(item); },
    }),
    forward: async (_target, item) => { forwarded.push(item.text); },
  });

  let takeCount = 0;
  let failPostTakeSettings = true;
  h.readSetting = source => {
    // On cycle 1 after take returned 'stale', simulate a transient settings read failure while settings still accept.
    if (takeCount === 1 && failPostTakeSettings && source === 'local') {
      failPostTakeSettings = false;
      throw new Error('transient settings failure');
    }
    return h.settings[source ?? 'merged'];
  };
  h.dispatch = async args => {
    if (args.action === 'take') {
      takeCount++;
      if (takeCount === 1) {
        return { id: 'stale', text: 'prior cycle item', recoverable: true, nativeHandoff: true };
      }
      // Cycle 2: server claims 'fresh' and exposes it, but the reply is lost and policy tightens to hold.
      await receiver.call(args, { callerSessionId: h.id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } });
      h.settings.local = 'hold';
      throw new Error('lost second take reply');
    }
    return receiver.call(args, { callerSessionId: h.id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } });
  };
  try {
    await h.start();
    await h.tick(); // Cycle 1: takes 'stale' (sets run.unsubmittedId = 'stale'), then post-take permitsInbox throws.
    await h.tick(); // Cycle 2: permitsInbox passes -> clears stale unsubmittedId before awaitingTake -> take claims 'fresh', loses reply.
    await h.tick(); // Cycle 3: policy is 'hold' -> must send { action: 'hand_off', unsubmitted: true }, NOT { action: 'hand_off', id: 'stale' }!
    await receiver.close();
    assert.deepEqual(h.prompts, []);
    const handOffCall = h.calls.find(c => c.action === 'hand_off');
    assert.ok(handOffCall, 'expected a hand_off call');
    assert.equal(handOffCall.id, undefined, 'stale unsubmittedId must not mask awaitingTake');
    assert.equal(handOffCall.unsubmitted, true, 'policyHandOff must send unsubmitted: true for lost take reply');
    assert.deepEqual(forwarded, ['newly claimed message', 'queued behind fresh']);
  } finally {
    await receiver.close();
  }
});

test('R11 [C5 P1-1]: schedule catch passes unsubmittedId on hand_off for interrupted claim release denial while omitting id for submitted/ambiguous claims', async () => {
  const scenarios = [
    {
      name: 'interrupted release denied forwards both M1 and M2',
      failAction: 'release',
      submit: async () => ({ drop: 'the session was stopped and nobody has sent input since' }),
      expectedHandOffId: 'm1',
      expectedForwarded: ['M1 message', 'M2 follower'],
    },
    {
      name: 'submitted settle denied omits id and forwards only M2',
      failAction: 'settle',
      submit: async args => ({ text: args.text }),
      expectedHandOffId: undefined,
      expectedForwarded: ['M2 follower'],
    },
    {
      name: 'ambiguous abandon denied omits id and forwards only M2',
      failAction: 'abandon',
      submit: async () => { throw new Error('lost prompt submit reply'); },
      expectedHandOffId: undefined,
      expectedForwarded: ['M2 follower'],
    },
  ];

  for (const scenario of scenarios) {
    const hooks = new Map(), timers = [], calls = [], forwarded = [];
    const queue = [
      { id: 'm1', text: 'M1 message', queued: true, taken: false },
      { id: 'm2', text: 'M2 follower', queued: true, taken: false },
    ];
    let openCount = 0;
    const receiver = claudeModReceiver({
      resolve: async () => ({ sessionId: 'sess-r11-c5', entrypoint: 'cli' }),
      open: () => {
        const generation = ++openCount;
        return {
          take() {
            if (generation > 1) return null;
            const head = queue.find(item => !item.taken);
            if (!head) return null;
            head.taken = true;
            return { id: head.id, text: head.text, queued: head.queued };
          },
          renew() {},
          release(id) {
            const head = queue[0];
            if (!head?.taken || head.id !== id) return false;
            head.taken = false;
            return true;
          },
          async close(pass) {
            if (!pass?.forward) return;
            for (const item of queue.splice(0)) {
              if (item.taken && (pass.exposedId === undefined || pass.exposedId === item.id)) continue;
              await pass.forward({ text: item.text });
            }
          },
        };
      },
      forward: async (_target, item) => { forwarded.push(item.text); },
    });

    const $ = {
      plugin: { name: 'multi-agent-bridge' },
      session: { id: async () => 'sess-r11-c5' },
      env: { get: async () => 'cli' },
      settings: { read: async () => undefined },
      clock: {
        after(ms, callback) {
          const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(timer);
          return timer;
        },
      },
      mcp: {
        connect: async () => ({ isConnected: true, server: 'own-bridge' }),
        call: async (_server, _tool, args) => {
          calls.push(args);
          if (args.action === scenario.failAction && args.id === 'm1') {
            return {
              isError: true,
              _meta: { 'multi-agent-bridge/outcome': { outcome: { reason: 'access_denied' } } },
              content: [{ type: 'text', text: 'access_denied' }],
            };
          }
          try {
            const result = await receiver.call(args, {
              callerSessionId: 'sess-r11-c5',
              metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' },
            });
            return { structuredContent: result };
          } catch (error) {
            return {
              isError: true,
              _meta: { 'multi-agent-bridge/outcome': { outcome: { reason: error.reason } } },
              content: [{ type: 'text', text: error.message }],
            };
          }
        },
      },
      prompt: { submit: scenario.submit },
    };

    try {
      register((name, fn) => hooks.set(name, fn));
      await hooks.get('session.start')($, { isInteractive: true, surface: null }, async () => ({}));
      const tick = async () => {
        const timer = timers.find(t => !t.cancelled);
        assert.ok(timer, 'expected scheduled timer');
        timer.cancel();
        await timer.callback();
      };
      await tick(); // take(m1) -> submit -> disposition fails access_denied -> closeInbox(hand_off)
      await new Promise(setImmediate);
      await tick(); // fresh instance polls cleanly

      assert.deepEqual(
        calls.map(c => [c.action, c.id]),
        [
          ['take', undefined],
          [scenario.failAction, 'm1'],
          ['hand_off', scenario.expectedHandOffId],
          ['take', undefined],
        ],
        scenario.name,
      );
      assert.notEqual(calls[3].instance, calls[0].instance, `${scenario.name}: instance must rotate after hand_off`);
      assert.deepEqual(forwarded, scenario.expectedForwarded, scenario.name);
    } finally {
      await receiver.close();
    }
  }
});
