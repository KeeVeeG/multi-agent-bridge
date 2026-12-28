import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ServerResponse } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { CallDeadlineError, deadlineOf, startCall } from '../lib/call-time.mjs';
import { createClaudeModInbox, sendToClaudeMod } from '../lib/providers/claude/mod-inbox.mjs';
import { claudeModReceiver } from '../lib/providers/claude/mod-receiver.mjs';
import { withStateLockAsync } from '../lib/state-lock.mjs';

function fixture(t) {
  const stateDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mod-')));
  const endpoint = { pid: process.pid, sessionId: randomUUID(), procStart: '12345', pidDomain: 'local',
    token: randomBytes(16).toString('hex') };
  const listeners = [];
  t.after(async () => {
    for (const inbox of listeners.reverse()) await inbox.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const open = (window = endpoint) => {
    const inbox = createClaudeModInbox(stateDir, window);
    listeners.push(inbox);
    return inbox;
  };
  const registration = path.join(stateDir, 'claude-mod-inbox', `${endpoint.pid}.json`);
  return { stateDir, endpoint, open, registration,
    send: (options = {}) => sendToClaudeMod({ stateDir, endpoint, message: 'A new message\nwith Unicode Ж', verify: async () => {}, ...options }) };
}

test('authenticated queue receipts precede polling and a renewing busy mod can outlast the sender deadline', async t => {
  const f = fixture(t), inbox = f.open();
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  await inbox.ready();
  let verified = 0;
  const first = await f.send({ verify: async () => { verified++; } });
  assert.deepEqual(first, { status: 'queued', method: 'claude_mod', acknowledged: true });
  assert.equal(inbox.hasPending(), true);
  const item = await inbox.take();
  assert.equal(item.queued, true);
  assert.equal(verified, 1);
  assert.equal(item.text, 'A new message\nwith Unicode Ж');
  now += 90_000;
  inbox.renew(); // The mod renews while Claude holds the claimed prompt.
  assert.deepEqual(await f.send({ message: 'A second sender', verify: async () => { verified++; } }), first);
  assert.deepEqual(await f.send({ message: 'Third' }), first);
  now += 90_000;
  await assert.rejects(f.send({ message: 'Unread' }), { reason: 'target_busy' });
  assert.equal(verified, 2);
  assert.equal(inbox.settle(randomUUID(), true), false);
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal(inbox.settle(item.id, true), false);
  const next = await inbox.take();
  assert.equal(next.text, 'A second sender');
  assert.notEqual(next.id, item.id);
  inbox.settle(next.id, true);
  const third = await inbox.take();
  assert.equal(third.text, 'Third');
  inbox.settle(third.id, true);
  assert.equal(inbox.hasPending(), false);
  const record = fs.readFileSync(f.registration, 'utf8');
  assert.ok(!record.includes(f.endpoint.token) && !record.includes('A new message'));
});

test('repeated polls for a lost claim keep the same FIFO open past the initial lease', async t => {
  const f = fixture(t), inbox = f.open();
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const receiver = claudeModReceiver({ resolve: async () => ({ ...f.endpoint, entrypoint: 'cli' }), open: () => inbox });
  const args = { action: 'take', instance: randomUUID(), session_id: f.endpoint.sessionId };
  const context = { callerSessionId: args.session_id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
  try {
    await inbox.ready();
    assert.equal((await f.send({ message: 'head' })).status, 'queued');
    const first = await receiver.call(args, context);
    assert.equal(first.text, 'head');
    for (let retry = 0; retry < 3; retry++) {
      now += 15_000;
      assert.deepEqual(await receiver.call(args, context), first);
    }
    assert.equal((await f.send({ message: 'follower' }))?.status, 'queued');
    await receiver.call({ ...args, action: 'settle', id: first.id, accepted: true }, context);
    assert.equal((await receiver.call(args, context)).text, 'follower');
  } finally { await receiver.close(); }
});

test('a slow final caller proof cannot let a sender bypass the queue after lease expiry', async t => {
  const f = fixture(t), inbox = f.open();
  let now = performance.now(), enter, resume, proofs = 0;
  t.mock.method(performance, 'now', () => now);
  const waiting = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { resume = resolve; });
  const receiver = claudeModReceiver({ open: () => inbox, resolve: async () => {
    if (++proofs === 2) { enter(); await held; }
    return { ...f.endpoint, entrypoint: 'cli' };
  } });
  const args = { action: 'take', instance: randomUUID(), session_id: f.endpoint.sessionId };
  const context = { callerSessionId: args.session_id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
  await inbox.ready();
  await f.send({ message: 'head' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const taking = receiver.call(args, context);
  try {
    await waiting;
    now += 41_000;
    t.mock.timers.tick(41_000);
    await assert.rejects(f.send({ message: 'later' }), { reason: 'target_busy' });
    resume();
    assert.equal((await taking).text, 'head');
    await receiver.call({ ...args, action: 'renew' }, context);
    assert.equal((await f.send({ message: 'later' })).status, 'queued');
  } finally { resume(); await taking; await receiver.close(); }
});

test('a later sender can finish uploading first while consumption stays in admission order', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  let release, admitted;
  const held = new Promise(resolve => { release = resolve; });
  const checking = new Promise(resolve => { admitted = resolve; });
  const first = f.send({ message: 'first', verify: () => { admitted(); return held; } });
  try {
    await checking;
    assert.equal(inbox.hasPending(), false);
    assert.equal((await f.send({ message: 'second' })).status, 'queued');
  } finally { release(); }
  await first;
  for (const expected of ['first', 'second']) {
    const item = await inbox.take();
    assert.equal(item.text, expected);
    inbox.settle(item.id, true);
  }
});

test('a sender cancelled during verification leaves no message for the next poll', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const controller = new AbortController();
  const stopped = assert.rejects(f.send({ signal: controller.signal, verify: async () => { controller.abort(); } }),
    error => error.code === 'ABORT_ERR' && !error.deliveryUnknown);
  await stopped;
  assert.equal(inbox.hasPending(), false);
  await f.send({ message: 'Still wanted' });
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  inbox.settle(next.id, true);
});

test('queue capacity counts full bodies and a claimed item, and frees space at settlement', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const message = 'x'.repeat(1_048_576);
  await f.send({ message });
  const claimed = await inbox.take();
  for (let i = 0; i < 3; i++) await f.send({ message });
  let verified = false;
  await assert.rejects(f.send({ verify: async () => { verified = true; } }),
    error => error.reason === 'target_busy' && !error.deliveryUnknown);
  assert.equal(verified, false);
  inbox.settle(claimed.id, true);
  await f.send({ message: 'Still wanted' });
  for (let i = 0; i < 3; i++) {
    const item = await inbox.take();
    assert.equal(item.text, message);
    inbox.settle(item.id, true);
  }
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  inbox.settle(next.id, true);
});

test('only an absent/inactive exact window can select native transport', async t => {
  const f = fixture(t);
  assert.equal(await f.send(), null);
  const inbox = f.open();
  await inbox.ready();
  assert.equal(await f.send({ endpoint: { ...f.endpoint, sessionId: randomUUID() } }), null);
  let verified = 0;
  await assert.rejects(f.send({ endpoint: { ...f.endpoint, token: randomBytes(16).toString('hex') },
    verify: async () => { verified++; } }), { reason: 'target_unverified' });
  assert.equal(verified, 0);
  await inbox.close();
  assert.equal(await f.send(), null);
});

test('publication can retry on the same inbox; damaged neighbors count against capacity but stay isolated', async t => {
  const f = fixture(t), inbox = f.open(), dir = path.dirname(f.registration);
  fs.mkdirSync(dir, { mode: 0o700 });
  const first = f.endpoint.pid + 1;
  for (let pid = first; pid < first + 256; pid++) fs.writeFileSync(path.join(dir, `${pid}.json`), '{');
  await assert.rejects(inbox.take(), { reason: 'server_busy' });
  assert.equal(fs.existsSync(f.registration), false);
  fs.unlinkSync(path.join(dir, `${first}.json`));
  await inbox.ready();
  await assert.rejects(f.send({ endpoint: { ...f.endpoint, pid: first + 1 } }), { reason: 'state_unavailable' });
  assert.equal(fs.readFileSync(path.join(dir, `${first + 1}.json`), 'utf8'), '{');
  const sent = f.send();
  const item = await inbox.take();
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal((await sent).acknowledged, true);
});

test('check the live target again before sending any text', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const error = Object.assign(new Error('Window switched.'), { reason: 'target_changed' });
  await assert.rejects(f.send({ verify: async () => { throw error; } }), error);
  const controller = new AbortController();
  const waiting = inbox.take({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { code: 'ABORT_ERR' });
});

test('a later policy refusal or an abandoned claim consumes only that exact queued message', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  for (const message of ['refused', 'uncertain', 'next']) assert.equal((await f.send({ message })).status, 'queued');
  const first = await inbox.take();
  assert.equal(first.text, 'refused');
  assert.equal(inbox.settle(first.id, false), true);
  const second = await inbox.take();
  assert.equal(second.text, 'uncertain');
  assert.equal(inbox.abandon(first.id), false);
  assert.equal(inbox.abandon(second.id), true);
  const third = await inbox.take();
  assert.equal(third.text, 'next');
  assert.equal(inbox.settle(third.id, true), true);
  assert.equal(inbox.hasPending(), false);
});

test('a released message keeps its place; a hand-off forwards in order what Claude never saw while intake stays open', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  for (const message of ['seen', 'released', 'queued']) await f.send({ message, from: `Codex task ${message} Ж` });
  const seen = await inbox.take();
  assert.equal(inbox.settle(seen.id, true), true);
  const released = await inbox.take();
  assert.equal(inbox.release(released.id), true);
  assert.equal(inbox.release(released.id), false);
  assert.deepEqual(await inbox.take(), released, 'after Esc the same claim returns at the head');
  assert.equal(inbox.release(released.id), true);
  // A sender still verifying its target holds its place without text.
  let resume, verifying;
  const checked = new Promise(resolve => { verifying = resolve; });
  const uploading = f.send({ message: 'uploading', verify: () => { verifying(); return new Promise(resolve => { resume = resolve; }); } });
  await checked;
  const forwarded = [];
  let reachedUpload;
  const waiting = new Promise(resolve => { reachedUpload = resolve; });
  const closing = inbox.close({ forward: async item => { if (forwarded.push(item) === 2) reachedUpload(); } });
  await waiting;
  assert.equal(await inbox.take(), null, 'nothing is offered to Claude during a hand-off');
  assert.equal((await f.send({ message: 'during hand-off' })).status, 'queued');
  resume();
  assert.equal((await uploading).status, 'queued');
  await closing;
  assert.deepEqual(forwarded.map(item => item.text), ['released', 'queued', 'uploading', 'during hand-off']);
  assert.deepEqual(forwarded.map(item => item.from), ['Codex task released Ж', 'Codex task queued Ж', undefined, undefined]);
  assert.equal(fs.existsSync(f.registration), false);
  assert.equal(await f.send({ message: 'after' }), null, 'later messages use the native inbox');
});

test('a blocked hand-off holds the FIFO head through pre-write retries and rejects new intake', async t => {
  const f = fixture(t), inbox = f.open(), attempts = [];
  await inbox.ready();
  for (const message of ['A', 'B']) await f.send({ message });
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = inbox.close({ signal: controller.signal, forward: async ({ text }) => {
    attempts.push(text);
    const reason = ['target_busy', 'target_unverified'][attempts.length - 1];
    if (reason) throw Object.assign(new Error(), { reason, deliveryUnknown: false });
  } });
  try {
    await new Promise(setImmediate);
    assert.deepEqual(attempts, ['A']);
    await assert.rejects(f.send({ message: 'C' }), { reason: 'target_busy' });
    t.mock.timers.tick(250);
    await new Promise(setImmediate);
    assert.deepEqual(attempts, ['A', 'A']);
    t.mock.timers.tick(1_000);
    await new Promise(setImmediate);
    assert.deepEqual(attempts, ['A', 'A', 'A', 'B']);
  } finally { controller.abort(); await closing; }
});

test('a hand-off bounds pre-write retries and never repeats ambiguous or permanent failures', async t => {
  const f = fixture(t), inbox = f.open(), attempts = [];
  await inbox.ready();
  for (const message of ['busy', 'uncertain', 'changed', 'last']) await f.send({ message });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = inbox.close({ forward: async ({ text }) => {
    attempts.push(text);
    if (text !== 'last') throw Object.assign(new Error(), {
      reason: text === 'changed' ? 'target_changed' : 'target_busy', deliveryUnknown: text === 'uncertain',
    });
  } });
  for (const ms of [250, 1_000]) { await new Promise(setImmediate); t.mock.timers.tick(ms); }
  await closing;
  assert.deepEqual(attempts, ['busy', 'busy', 'busy', 'uncertain', 'changed', 'last']);
});

test('server shutdown stops admission even when a policy hand-off is already in progress', async t => {
  for (const policy of [false, true]) {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    for (const message of ['claimed', 'waiting']) await f.send({ message });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const receiver = claudeModReceiver({ resolve: async () => ({ ...f.endpoint, entrypoint: 'cli' }),
      open: () => inbox, forward: () => held });
    const args = { action: 'take', instance: randomUUID(), session_id: f.endpoint.sessionId };
    const context = { callerSessionId: args.session_id, metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
    await receiver.call(args, context);
    if (policy) await receiver.call({ ...args, action: 'hand_off' }, context);
    const closing = receiver.close();
    try { await assert.rejects(f.send({ message: 'too late' }), { reason: 'target_busy' }); }
    finally { release(); await closing; }
  }
});

test('a hand-off drops a claim Claude may have seen; a released claim tells an older sender no turn took it', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const request = https.request;
  let legacy = true;
  t.mock.method(https, 'request', (options, ...args) => {
    const headers = { ...options.headers };
    if (legacy) delete headers['X-Bridge-Receipt'];
    return request({ ...options, headers }, ...args);
  });
  const old = f.send({ message: 'older sender' });
  const claim = await inbox.take();
  assert.equal(claim.queued, undefined);
  assert.equal(inbox.release(claim.id), true);
  await assert.rejects(old, { reason: 'request_rejected' });
  legacy = false;
  await f.send({ message: 'possibly seen' });
  assert.equal((await inbox.take()).text, 'possibly seen');
  const forwarded = [];
  await inbox.close({ forward: async item => { forwarded.push(item); } });
  assert.deepEqual(forwarded, []);
});

test('a queue head taken by the transport can still be forwarded until its ID was exposed to the hook', async t => {
  for (const exposed of [false, true]) {
    const f = fixture(t), inbox = f.open(), forwarded = [];
    await inbox.ready();
    for (const message of ['A', 'B']) await f.send({ message });
    const offered = await inbox.take();
    await inbox.close({ forward: async item => { forwarded.push(item.text); }, exposedId: exposed ? offered.id : null });
    assert.deepEqual(forwarded, exposed ? ['B'] : ['A', 'B']);
  }
});

test('a legacy sender disconnecting after take preserves the claim and queued followers', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  // A 1.2.1 sender omits queue negotiation and keeps waiting for prompt submission.
  const request = https.request;
  const legacy = t.mock.method(https, 'request', (options, ...args) => {
    const headers = { ...options.headers };
    delete headers['X-Bridge-Receipt'];
    return request({ ...options, headers }, ...args);
  });
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const writeContinue = ServerResponse.prototype.writeContinue;
  const observe = t.mock.method(ServerResponse.prototype, 'writeContinue', function (...args) {
    this.once('close', closed);
    return writeContinue.apply(this, args);
  });
  const controller = new AbortController();
  const oldSend = assert.rejects(f.send({ signal: controller.signal }), { reason: 'delivery_unconfirmed' });
  const first = await inbox.take();
  legacy.mock.restore();
  observe.mock.restore();
  assert.equal((await f.send({ message: 'queued follower' })).status, 'queued');
  controller.abort();
  await Promise.all([oldSend, disconnected]);
  assert.equal(inbox.settle(first.id, true), true);
  const follower = await inbox.take();
  assert.equal(follower.text, 'queued follower');
  assert.equal(inbox.settle(follower.id, true), true);
  assert.equal(inbox.hasPending(), false);
});

test('a lost queue acknowledgement is uncertain and leaves the accepted body only in its original window', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const writeHead = ServerResponse.prototype.writeHead;
  const drop = t.mock.method(ServerResponse.prototype, 'writeHead', function (status, ...args) {
    if (status === 202) this.socket.destroy();
    return writeHead.call(this, status, ...args);
  });
  await assert.rejects(f.send(), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  drop.mock.restore();
  const claimed = await first.take();
  assert.ok(claimed);
  assert.equal(first.hasPending(), true);
  const replacement = f.open();
  await assert.rejects(replacement.ready(), { reason: 'target_busy' });
  await first.close();
  await replacement.ready();
  assert.equal(first.hasPending(), false);
  assert.equal(replacement.settle(claimed.id, true), false);
  const next = f.send({ message: 'After reload.' });
  const item = await replacement.take();
  assert.equal(item.text, 'After reload.');
  replacement.settle(item.id, true);
  assert.equal((await next).acknowledged, true);
});

test('switching conversations after TLS authentication cuts off a stale sender during verification', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const second = f.open({ ...f.endpoint, sessionId: randomUUID() });
  await assert.rejects(f.send({ verify: () => second.ready() }), { reason: 'target_changed' });
  await first.close();
  assert.ok(fs.existsSync(f.registration));
});

test('independent listeners preserve the old generation until its native hand-off completes', async t => {
  const f = fixture(t), first = f.open(), replacement = f.open();
  await first.ready();
  for (const message of ['A', 'B']) await f.send({ message });
  let release, entered;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const forwarded = [];
  const closing = first.close({ forward: async ({ text }) => {
    if (text === 'A') { entered(); await hold; }
    forwarded.push(text);
  } });
  try {
    await started;
    await assert.rejects(replacement.ready(), { reason: 'target_busy' });
    assert.equal((await f.send({ message: 'C' })).status, 'queued');
    const request = https.request;
    t.mock.method(https, 'request', (options, ...args) => {
      const headers = { ...options.headers };
      delete headers['X-Bridge-Receipt'];
      return request({ ...options, headers }, ...args);
    });
    await assert.rejects(f.send({ message: 'legacy', verify: () => assert.fail('Unexpected legacy admission') }), { reason: 'target_busy' });
  } finally { release(); await closing; }
  await replacement.ready();
  assert.deepEqual(forwarded, ['A', 'B', 'C']);
});

test('an idle listener yields and a stale registration with a live owner PID can be replaced', async t => {
  const f = fixture(t), first = f.open(), second = f.open(), third = f.open();
  await first.ready();
  await second.ready();
  await assert.rejects(first.take(), { reason: 'caller_changed' });
  const record = fs.readFileSync(f.registration);
  await second.close();
  fs.writeFileSync(f.registration, record); // A stopped listener can leave its address behind.
  await third.ready();
  assert.equal((await f.send({ message: 'after reload' })).status, 'queued');
  assert.equal((await third.take()).text, 'after reload');
});

test('C5-P1#2: mod-inbox registration reader retries transient sharing violations, open/read sameFile races, and fresh-mtime truncated JSON', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Transient sharing violation (EPERM on win32, EBUSY cross-platform) on openSync retries and succeeds.
  {
    const transientCode = process.platform === 'win32' ? 'EPERM' : 'EBUSY';
    const origOpen = fs.openSync;
    let attempts = 0;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === f.registration && attempts++ < 2) {
        throw Object.assign(new Error('transient mod-inbox sharing violation'), { code: transientCode });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const res = await f.send({ message: 'after sharing retry' });
      assert.equal(res.status, 'queued');
      assert.ok(attempts >= 3);
      const item = await inbox.take();
      assert.equal(item.text, 'after sharing retry');
      inbox.settle(item.id, true);
    } finally { mock.mock.restore(); }
  }

  // 2. Transient open-phase sameFile mismatch retries and succeeds.
  {
    const origFstat = fs.fstatSync;
    let mismatched = false;
    const mock = t.mock.method(fs, 'fstatSync', (fd, ...rest) => {
      const stat = origFstat.call(fs, fd, ...rest);
      if (!mismatched) {
        mismatched = true;
        const badIno = typeof stat.ino === 'bigint' ? stat.ino + 1234n : stat.ino + 1234;
        return { ...stat, ino: badIno, isFile: () => true, isSymbolicLink: () => false };
      }
      return stat;
    });
    try {
      const res = await f.send({ message: 'after sameFile retry' });
      assert.equal(res.status, 'queued');
      assert.equal(mismatched, true);
      const item = await inbox.take();
      assert.equal(item.text, 'after sameFile retry');
      inbox.settle(item.id, true);
    } finally { mock.mock.restore(); }
  }

  // 3. Transient lstat -> open ENOENT race retries and succeeds.
  {
    const origOpen = fs.openSync;
    let raced = false;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === f.registration && !raced) {
        raced = true;
        throw Object.assign(new Error('renamed mid-open'), { code: 'ENOENT' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const res = await f.send({ message: 'after enoent race' });
      assert.equal(res.status, 'queued');
      assert.equal(raced, true);
      const item = await inbox.take();
      assert.equal(item.text, 'after enoent race');
      inbox.settle(item.id, true);
    } finally { mock.mock.restore(); }
  }

  // 4. Fresh-mtime truncated JSON (reaches JSON.parse SyntaxError) retries and succeeds once the full JSON is written.
  {
    const fullText = fs.readFileSync(f.registration, 'utf8');
    fs.writeFileSync(f.registration, '{"pid":');
    const origLstat = fs.lstatSync;
    let seenTruncated = 0;
    const mock = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      if (target === f.registration && seenTruncated === 3) {
        seenTruncated++;
        fs.writeFileSync(f.registration, fullText);
      } else if (target === f.registration) {
        seenTruncated++;
      }
      return origLstat.call(fs, target, ...rest);
    });
    try {
      const res = await f.send({ message: 'after fresh-json retry' });
      assert.equal(res.status, 'queued');
      assert.ok(seenTruncated >= 4);
      const item = await inbox.take();
      assert.equal(item.text, 'after fresh-json retry');
      inbox.settle(item.id, true);
    } finally {
      mock.mock.restore();
      fs.writeFileSync(f.registration, fullText);
    }
  }
});

test('R2-C5#2 & #3: mod-inbox statSnapshot uses bigint lstat and publish() skips transient Atomics.wait retries under state.lock', async t => {
  const f = fixture(t), inbox = f.open(), dir = path.dirname(f.registration);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const transientCode = process.platform === 'win32' ? 'EPERM' : 'EBUSY';

  // 1. Seed 8 locked neighbor registrations; publish() must fail fast (1 openSync per neighbor, zero Atomics.wait starvation under state.lock).
  const lockedNeighbors = new Map();
  for (let i = 1; i <= 8; i++) {
    const pid = f.endpoint.pid + 100 + i;
    const neighborFile = path.join(dir, `${pid}.json`);
    fs.writeFileSync(neighborFile, JSON.stringify({ pid, owner: pid, window: 'w', generation: randomUUID(), port: 12345 }));
    lockedNeighbors.set(neighborFile, 0);
  }
  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (lockedNeighbors.has(file)) {
      lockedNeighbors.set(file, lockedNeighbors.get(file) + 1);
      throw Object.assign(new Error('locked mod-inbox neighbor'), { code: transientCode });
    }
    return origOpen.call(fs, file, ...rest);
  });
  try {
    const started = performance.now();
    await inbox.ready();
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `publish() under state.lock must not sleep 600ms per locked neighbor, took ${elapsed}ms`);
    for (const [file, count] of lockedNeighbors) {
      assert.equal(count, 1, `neighbor ${path.basename(file)} must be read once with retryTransient=false`);
    }
  } finally {
    openMock.mock.restore();
    for (const file of lockedNeighbors.keys()) fs.unlinkSync(file);
  }

  // 2. statSnapshot uses { bigint: true } and preserves 64-bit ino/mtimeNs/ctimeNs while recovering from fresh truncated JSON.
  const fullText = fs.readFileSync(f.registration, 'utf8');
  fs.writeFileSync(f.registration, '{"pid":');
  const origLstat = fs.lstatSync;
  const origFstat = fs.fstatSync;
  const seenBigint = [];
  let attempt = 0;
  let lstatInAttempt = 0;
  let restored = false;
  let trackedFd = -1;
  const baseIno = 9007199254740992n; // 2^53: baseIno vs baseIno + 1n lose precision as float64 Number.
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const synthStat = (stat, step) => ({
    dev: stat.dev,
    ino: baseIno + BigInt(step % 2),
    size: stat.size,
    mtimeNs: nowNs + BigInt(step),
    ctimeNs: nowNs + BigInt(step),
    mtimeMs: nowNs / 1_000_000n,
    isFile: () => true,
    isSymbolicLink: () => false,
  });

  const openTrackMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    const fd = origOpen.call(fs, file, ...rest);
    if (file === f.registration && !restored) trackedFd = fd;
    return fd;
  });
  const fstatMock = t.mock.method(fs, 'fstatSync', (fd, options, ...rest) => {
    const stat = origFstat.call(fs, fd, options, ...rest);
    if (!restored && fd === trackedFd && options?.bigint) {
      return synthStat(stat, attempt);
    }
    return stat;
  });
  const lstatMock = t.mock.method(fs, 'lstatSync', (target, options, ...rest) => {
    const stat = origLstat.call(fs, target, options, ...rest);
    if (target === f.registration) {
      seenBigint.push(Boolean(options?.bigint));
      if (!restored && options?.bigint) {
        lstatInAttempt++;
        const currentStep = attempt;
        if (lstatInAttempt === 3) {
          // 3rd lstat is statSnapshot after JSON.parse fails; advance attempt for next loop.
          lstatInAttempt = 0;
          attempt++;
          if (attempt >= 4) {
            restored = true;
            fs.writeFileSync(f.registration, fullText);
          }
        }
        return synthStat(stat, currentStep);
      }
    }
    return stat;
  });
  try {
    const res = await f.send({ message: 'after bigint snapshot retry' });
    assert.equal(res.status, 'queued');
    assert.ok(attempt >= 4, 'must retry across multiple statSnapshot calls');
    assert.ok(seenBigint.length >= 12 && seenBigint.every(Boolean), 'all lstatSync calls on mod-inbox registration must pass { bigint: true }');
    const item = await inbox.take();
    assert.equal(item.text, 'after bigint snapshot retry');
    inbox.settle(item.id, true);
  } finally {
    lstatMock.mock.restore();
    fstatMock.mock.restore();
    openTrackMock.mock.restore();
    fs.writeFileSync(f.registration, fullText);
  }
});

test('R7#2: 400-rejected legacy and queued slots are removed immediately and reply() guards writableEnded during close({ forward })', async t => {
  // 1. Legacy sender sends invalid UTF-8 while a 202-acknowledged follower is queued; calling close({ forward })
  //    immediately after res.end() (before socket close) must not crash with ERR_HTTP_HEADERS_SENT and must forward the follower.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    const record = JSON.parse(fs.readFileSync(f.registration, 'utf8'));
    const key = Buffer.from(f.endpoint.token, 'hex');
    const windowHeader = record.window;

    let releaseContinue;
    const gotContinue = new Promise(resolve => { releaseContinue = resolve; });
    const legacyReq = https.request({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      agent: false,
      host: '127.0.0.1',
      port: record.port,
      method: 'POST',
      path: '/',
      pskCallback: () => ({ identity: record.generation, psk: key }),
      checkServerIdentity: () => undefined,
      headers: {
        Expect: '100-continue',
        'Content-Length': 2,
        'X-Bridge-Window': windowHeader,
      },
    });
    const legacyStatus = new Promise((resolve, reject) => {
      legacyReq.once('error', reject);
      legacyReq.once('response', res => { res.resume(); resolve(res.statusCode); });
    });
    legacyReq.once('continue', releaseContinue);
    legacyReq.flushHeaders();
    await gotContinue;

    // Queue a 202-acknowledged follower behind the in-flight legacy upload.
    assert.deepEqual(await f.send({ message: 'queued follower after 400' }), {
      status: 'queued',
      method: 'claude_mod',
      acknowledged: true,
    });

    const forwarded = [];
    let closing;
    const origEnd = ServerResponse.prototype.end;
    const endMock = t.mock.method(ServerResponse.prototype, 'end', function (...args) {
      const result = origEnd.apply(this, args);
      if (this.statusCode === 400 && !closing) {
        assert.equal(this.writableEnded, true);
        closing = inbox.close({ forward: async item => { forwarded.push(item.text); } });
      }
      return result;
    });
    try {
      legacyReq.end(Buffer.from([0xff, 0xfe]));
      assert.equal(await legacyStatus, 400);
      assert.ok(closing, 'expected 400 response end hook to trigger close({ forward })');
      await closing;
      assert.deepEqual(forwarded, ['queued follower after 400']);
      assert.equal(inbox.hasPending(), false);
    } finally {
      endMock.mock.restore();
    }
  }

  // 2. Queued sender sending invalid UTF-8 while drain() is waiting on slot.wake removes the slot and forwards followers.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    const record = JSON.parse(fs.readFileSync(f.registration, 'utf8'));
    const key = Buffer.from(f.endpoint.token, 'hex');

    let releaseContinue;
    const gotContinue = new Promise(resolve => { releaseContinue = resolve; });
    const badQueuedReq = https.request({
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      agent: false,
      host: '127.0.0.1',
      port: record.port,
      method: 'POST',
      path: '/',
      pskCallback: () => ({ identity: record.generation, psk: key }),
      checkServerIdentity: () => undefined,
      headers: {
        Expect: '100-continue',
        'Content-Length': 2,
        'X-Bridge-Window': record.window,
        'X-Bridge-Receipt': 'queued',
      },
    });
    const badStatus = new Promise((resolve, reject) => {
      badQueuedReq.once('error', reject);
      badQueuedReq.once('response', res => { res.resume(); resolve(res.statusCode); });
    });
    badQueuedReq.once('continue', releaseContinue);
    badQueuedReq.flushHeaders();
    await gotContinue;

    assert.equal((await f.send({ message: 'follower after queued 400' })).status, 'queued');
    const forwarded = [];
    const closing = inbox.close({ forward: async item => { forwarded.push(item.text); } });
    await new Promise(setImmediate);
    badQueuedReq.end(Buffer.from([0xff, 0xfe]));
    assert.equal(await badStatus, 400);
    await closing;
    assert.deepEqual(forwarded, ['follower after queued 400']);
  }
});

test('R7#5: sendToClaudeMod timer honors signal deadlines and reports verify() timeouts distinctly from TLS-PSK auth failures', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Pre-write verify() timeout reports target_unverified with a verification message, NOT TLS-PSK auth failure.
  {
    let verifyEntered = false;
    await assert.rejects(
      f.send({ timeoutMs: 400, verify: () => { verifyEntered = true; return new Promise(() => {}); } }),
      error => error.reason === 'target_unverified' &&
        !error.deliveryUnknown &&
        !/Could not authenticate/i.test(error.message) &&
        /verify/i.test(error.message),
    );
    assert.equal(verifyEntered, true, 'verify() must have started before timeoutMs fired');
  }

  // 2. Active call deadline signal aborts with CallDeadlineError (BRIDGE_DEADLINE), not target_unverified/target_busy.
  {
    let verifyEntered = false;
    const call = startCall({ deadlineMs: 400 });
    try {
      await assert.rejects(
        f.send({ signal: call.signal, timeoutMs: 50_000, verify: () => { verifyEntered = true; return new Promise(() => {}); } }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.equal(verifyEntered, true, 'verify() must have started before call deadline fired');
    } finally { call.dispose(); }
  }

  // 3. Even when sendToClaudeMod's own timer fires before signal.aborted flips (remainingMs(signal) <= 0), it reports CallDeadlineError.
  {
    let now = performance.now();
    let verifyEntered = false;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 5000, startedAt: now });
    try {
      const sending = f.send({
        signal: call.signal,
        timeoutMs: 400,
        verify: async () => {
          verifyEntered = true;
          now += 6000; // Deadline elapsed monotonically while call.signal.aborted is still false.
          await new Promise(() => {});
        },
      });
      await assert.rejects(
        sending,
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.equal(verifyEntered, true, 'verify() must have started before timer fired');
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R8 [C5 P2-1]: sendToClaudeMod rounds tight deadlines up with Math.ceil and classifies deadlineBinding expiries as CallDeadlineError', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Tight fractional deadline (< 1ms remaining) must use Math.ceil (1ms, not 0ms) and even if the
  //    timer fires slightly early before remainingMs(signal) <= 0, deadlineBinding reports CallDeadlineError.
  {
    let now = 10_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 50.4, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const recordedDelays = [];
    let earlyTimerCallback = null;
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      recordedDelays.push(delay);
      // Capture sendToClaudeMod's timer (51ms = Math.ceil(50.4)) and fire it slightly early while rem > 0!
      if (delay === 51 && !earlyTimerCallback) {
        earlyTimerCallback = fn;
        return origSetTimeout(() => {
          // Advance clock by only 49ms so remainingMs(signal) is still +1.4ms > 0 and signal.aborted is false.
          now += 49;
          fn();
        }, 15);
      }
      return origSetTimeout(fn, delay, ...rest);
    });
    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          timeoutMs: 50_000,
          verify: () => new Promise(() => {}),
        }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.ok(recordedDelays.includes(51), `expected Math.ceil(50.4)=51ms delay, saw ${JSON.stringify(recordedDelays)}`);
      assert.ok(earlyTimerCallback, 'sendToClaudeMod timer must have been armed with ceiled deadline delay');
    } finally {
      timeoutMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. Sub-millisecond remaining deadline (0.4ms) rounds up to 1ms rather than 0ms.
  {
    let now = 20_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 0.4, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const recordedDelays = [];
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      recordedDelays.push(delay);
      return origSetTimeout(fn, delay, ...rest);
    });
    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          timeoutMs: 50_000,
          verify: () => new Promise(() => {}),
        }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.ok(recordedDelays.includes(1), `expected Math.ceil(0.4)=1ms delay, saw ${JSON.stringify(recordedDelays)}`);
      assert.equal(recordedDelays.includes(0), false, 'tight deadline must not round down to 0ms');
    } finally {
      timeoutMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. When timeoutMs < remainingMs(signal), deadlineBinding is false so verify() timeout still reports target_unverified.
  {
    const call = startCall({ deadlineMs: 5_000 });
    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          timeoutMs: 250,
          verify: () => new Promise(() => {}),
        }),
        error => error.reason === 'target_unverified' && !error.deliveryUnknown && /verify/i.test(error.message),
      );
    } finally {
      call.dispose();
    }
  }
});

test('R9 [C5 P1-1]: sender finishing upload after shutdown signal aborts never receives a false 202 Accepted', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  assert.equal((await f.send({ message: 'head' })).status, 'queued');

  let releaseVerify, verifyEntered;
  const inVerify = new Promise(resolve => { verifyEntered = resolve; });
  const uploading = f.send({
    message: 'late-uploader',
    verify: () => {
      verifyEntered();
      return new Promise(resolve => { releaseVerify = resolve; });
    },
  });
  await inVerify;

  let forwardEntered, releaseForward;
  const inForward = new Promise(resolve => { forwardEntered = resolve; });
  const shutdown = new AbortController();
  const forwarded = [];
  const closing = inbox.close({
    signal: shutdown.signal,
    forward: async item => {
      forwarded.push(item.text);
      forwardEntered();
      await new Promise(resolve => { releaseForward = resolve; });
    },
  });

  await inForward;
  // Abort shutdown while forward() is still pending (closing === true, closed === false),
  // then allow the already-admitted sender to finish uploading its body.
  shutdown.abort();
  releaseVerify();
  await assert.rejects(uploading, error => error.reason === 'delivery_unconfirmed' && error.deliveryUnknown === true);
  releaseForward();
  await closing;
  assert.deepEqual(forwarded, ['head']);
  assert.equal(inbox.hasPending(), false);
});

test('R9 [C5 P1-2]: close() retries transient Windows sharing errors on unlinkSync and ignores ENOENT', async t => {
  // 1. Transient sharing errors on unlinkSync retry and succeed on Windows.
  if (process.platform === 'win32') {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    assert.equal(fs.existsSync(f.registration), true);
    const origUnlink = fs.unlinkSync;
    let attempts = 0;
    const mock = t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      if (file === f.registration && attempts++ < 2) {
        const code = attempts === 1 ? 'EPERM' : 'EBUSY';
        throw Object.assign(new Error(`transient unlink ${code}`), { code });
      }
      return origUnlink.call(fs, file, ...rest);
    });
    try {
      await inbox.close();
      assert.equal(attempts, 3, 'close() must retry transient Windows sharing errors on unlinkSync');
      assert.equal(fs.existsSync(f.registration), false);
    } finally {
      mock.mock.restore();
    }
  }

  // 2. ENOENT on unlinkSync inside close() is ignored cleanly.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    const origUnlink = fs.unlinkSync;
    let sawEnoent = false;
    const mock = t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      if (file === f.registration) {
        origUnlink.call(fs, file, ...rest);
        sawEnoent = true;
        throw Object.assign(new Error('already removed'), { code: 'ENOENT' });
      }
      return origUnlink.call(fs, file, ...rest);
    });
    try {
      await inbox.close();
      assert.equal(sawEnoent, true);
      assert.equal(fs.existsSync(f.registration), false);
    } finally {
      mock.mock.restore();
    }
  }
});

test('R9 [C5 P1-3 & C9 P1-4]: close() aborts in-flight yieldPrevious/startup, skips unlink lock when unpublished or aborted, and take() races ready() against signal', async t => {
  const f = fixture(t);
  const dir = path.dirname(f.registration);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Stand up a silent TLS-PSK prior listener that accepts /yield and never replies.
  const priorGen = randomUUID();
  const key = Buffer.from(f.endpoint.token, 'hex');
  const windowHeader = Buffer.from(JSON.stringify([
    f.endpoint.pid, f.endpoint.sessionId, f.endpoint.procStart, f.endpoint.pidDomain,
  ])).toString('base64url');
  const silentSockets = new Set();
  let yieldHits = 0;
  let onYieldHit;
  const silentServer = https.createServer({
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'PSK-AES128-GCM-SHA256',
    pskCallback: (_socket, id) => (id === priorGen ? key : null),
  }, () => {
    yieldHits++;
    onYieldHit?.();
  });
  silentServer.on('connection', sock => {
    silentSockets.add(sock);
    sock.once('close', () => silentSockets.delete(sock));
  });
  await new Promise(resolve => silentServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const sock of silentSockets) sock.destroy();
    silentServer.close();
  });
  fs.writeFileSync(f.registration, JSON.stringify({
    pid: f.endpoint.pid,
    owner: process.pid,
    window: windowHeader,
    generation: priorGen,
    port: silentServer.address().port,
  }));

  // 1. take({ signal }) cancelled while ready() is blocked in yieldPrevious rejects immediately without blocking 5s,
  //    and close() aborts startAbort immediately and skips unlink lock because published === false.
  {
    const inbox = f.open();
    const hitYield = new Promise(resolve => { onYieldHit = resolve; });
    const takeAc = new AbortController();
    const taking = inbox.take({ signal: takeAc.signal });
    await hitYield;

    const t0 = performance.now();
    takeAc.abort();
    await assert.rejects(taking, { code: 'ABORT_ERR' });
    assert.ok(performance.now() - t0 < 1500, 'cancelled take() must not block on yieldPrevious');

    // Hold state.lock while calling close() to prove close() skips unlink lock when !published and aborts yieldPrevious promptly.
    let releaseLock;
    let lockAcquired;
    const locked = new Promise(resolve => { lockAcquired = resolve; });
    const lockHolder = withStateLockAsync(dir, async () => {
      lockAcquired();
      await new Promise(resolve => { releaseLock = resolve; });
    });
    await locked;
    try {
      const c0 = performance.now();
      await inbox.close();
      assert.ok(performance.now() - c0 < 1500, 'close() must abort yieldPrevious and skip unlink lock when unpublished');
    } finally {
      releaseLock();
      await lockHolder;
    }
    assert.ok(yieldHits >= 1);
  }

  // 2. close({ signal }) with an aborted signal (or signal aborting during contended lock) skips/aborts unlink lock immediately.
  {
    // Replace silent server registration cleanly by removing it first.
    fs.unlinkSync(f.registration);
    const inbox = f.open();
    await inbox.ready();
    let releaseLock, lockAcquired;
    const locked = new Promise(resolve => { lockAcquired = resolve; });
    const lockHolder = withStateLockAsync(dir, async () => {
      lockAcquired();
      await new Promise(resolve => { releaseLock = resolve; });
    });
    await locked;
    try {
      const ac = new AbortController();
      const c0 = performance.now();
      const closing = inbox.close({ signal: ac.signal });
      setTimeout(() => ac.abort(), 50);
      await closing;
      assert.ok(performance.now() - c0 < 1500, 'close({ signal }) must abort unlink lock wait immediately when signal aborts');
    } finally {
      releaseLock();
      await lockHolder;
    }
  }
});

test('R9 [C5 P1-4]: sendToClaudeMod passes a linked verifySignal preserving deadline and immediately aborts it on transport drop or timeout', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Finite deadline is preserved on verifySignal, and timeoutMs aborts verifySignal without aborting caller signal.
  {
    const call = startCall({ deadlineMs: 10_000 });
    let capturedSignal;
    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          timeoutMs: 250,
          verify: verifySignal => {
            capturedSignal = verifySignal;
            return new Promise(() => {});
          },
        }),
        error => error.reason === 'target_unverified' && !error.deliveryUnknown,
      );
      assert.ok(capturedSignal, 'verify() must receive per-attempt verifySignal');
      assert.equal(deadlineOf(capturedSignal), deadlineOf(call.signal), 'verifySignal must preserve finite call deadline');
      assert.equal(capturedSignal.aborted, true, 'verifySignal must be aborted immediately when sendToClaudeMod finishes early');
      assert.equal(call.signal.aborted, false, 'outer call signal must remain untouched by per-attempt timeout');
    } finally {
      call.dispose();
    }
  }

  // 2. Without deadline, verifySignal has no deadline and still aborts immediately on transport drop mid-verify.
  {
    const outer = new AbortController();
    let capturedSignal;
    let entered;
    const inVerify = new Promise(resolve => { entered = resolve; });
    const sending = f.send({
      signal: outer.signal,
      verify: verifySignal => {
        capturedSignal = verifySignal;
        entered();
        return new Promise(() => {});
      },
    });
    await inVerify;
    assert.equal(deadlineOf(capturedSignal), undefined);
    assert.equal(capturedSignal.aborted, false);
    // Drop the server while verify() is still pending.
    const rejected = assert.rejects(sending, error => error.reason === 'target_unverified' && !error.deliveryUnknown);
    await inbox.close();
    await rejected;
    assert.equal(capturedSignal.aborted, true, 'verifySignal must abort immediately when mod transport drops mid-verify');
    assert.equal(outer.signal.aborted, false);
  }
});

test('R10 [C5 P2-1]: sendToClaudeMod createVerifyScope adds 1ms headroom so IEEE-754 1-ULP rounding never breaks parentBinds', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // Exact IEEE-754 pair where verifyStartedAt + (parentDeadline - verifyStartedAt) < parentDeadline:
  // 2048.3 + (12144.9 - 2048.3) === 12144.899999999998 < 12144.9.
  let now = 2000;
  const nowMock = t.mock.method(performance, 'now', () => now);
  const call = startCall({ startedAt: 2000, deadlineMs: 10144.9 });
  assert.equal(deadlineOf(call.signal), 12144.9);
  assert.ok(2048.3 + (12144.9 - 2048.3) < 12144.9, 'sanity check IEEE-754 1-ULP underflow');

  let capturedSignal;
  try {
    now = 2048.3;
    const res = await f.send({
      signal: call.signal,
      verify: async verifySignal => {
        capturedSignal = verifySignal;
      },
    });
    assert.equal(res.status, 'queued');
    assert.ok(capturedSignal);
    assert.equal(
      deadlineOf(capturedSignal),
      deadlineOf(call.signal),
      'createVerifyScope must preserve exact parentDeadline when parentDeadline - startedAt rounds down by 1 ULP',
    );
  } finally {
    call.dispose();
    nowMock.mock.restore();
  }
});

test('R10 [C5 P2-3]: mod-inbox registration reader skips Atomics.wait retries when corrupt JSON has a future mtime (backward NTP jump)', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  const fullText = fs.readFileSync(f.registration, 'utf8');
  fs.writeFileSync(f.registration, '{"pid":');
  const futureDate = new Date(Date.now() + 10_000);
  fs.utimesSync(f.registration, futureDate, futureDate);

  const waits = t.mock.method(Atomics, 'wait', () => assert.fail('future-mtime corrupt registration must not stall event loop via Atomics.wait'));
  let opens = 0;
  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === f.registration) opens++;
    return origOpen.call(fs, file, ...rest);
  });
  try {
    await assert.rejects(f.send({ message: 'must fail fast' }), { reason: 'state_unavailable' });
    assert.equal(opens, 1);
    assert.equal(waits.mock.callCount(), 0);
  } finally {
    openMock.mock.restore();
    waits.mock.restore();
    fs.writeFileSync(f.registration, fullText);
  }
});

test('R13 [C5 P1-1]: sendToClaudeMod clears entry timer after beforeWrite when finite deadline <= timeoutMs, preserving full write reserve', async t => {
  // 1. Entry timer (50 s) would fire 20 ms after beforeWrite approves a write with 5.02 s left;
  //    clearing it lets the delayed 202 acknowledgement succeed within the remaining call deadline.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();

    let now = 10_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 55_000, startedAt: now });

    const origSetTimeout = globalThis.setTimeout;
    let entryTimerFired = false;
    let entryTimerArmed = false;
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (delay === 50_000 && !entryTimerArmed) {
        entryTimerArmed = true;
        // Compress the 50 s entry timer to 40 ms real time so any failure to clearTimeout destroys the socket before the 80 ms 202 reply.
        return origSetTimeout(() => {
          entryTimerFired = true;
          fn();
        }, 40);
      }
      return origSetTimeout(fn, delay, ...rest);
    });

    const origWriteHead = ServerResponse.prototype.writeHead;
    const origEnd = ServerResponse.prototype.end;
    let delayed202 = false;
    const writeHeadMock = t.mock.method(ServerResponse.prototype, 'writeHead', function (status, ...rest) {
      if (status === 202 && !delayed202) {
        delayed202 = true;
        this._delay202 = () => origWriteHead.call(this, status, ...rest);
        return this;
      }
      return origWriteHead.call(this, status, ...rest);
    });
    const endMock = t.mock.method(ServerResponse.prototype, 'end', function (...rest) {
      if (this._delay202) {
        const sendHeaders = this._delay202;
        this._delay202 = undefined;
        origSetTimeout(() => {
          if (!this.destroyed) {
            sendHeaders();
            origEnd.apply(this, rest);
          }
        }, 80);
        return this;
      }
      return origEnd.apply(this, rest);
    });

    try {
      const receipt = await f.send({
        signal: call.signal,
        timeoutMs: 50_000,
        verify: async () => {
          // 49.98 s elapsed: 5.02 s remain (>= WRITE_RESERVE_MS 5 s, and <= timeoutMs 50 s).
          now += 49_980;
        },
      });
      assert.deepEqual(receipt, { status: 'queued', method: 'claude_mod', acknowledged: true });
      assert.equal(entryTimerArmed, true, 'entry timer must have been armed');
      assert.equal(delayed202, true, '202 response must have been delayed past the shortened entry timer');
      assert.equal(entryTimerFired, false, 'entry timer must be cleared after beforeWrite when remainingMs <= timeoutMs');
      const item = await inbox.take();
      assert.equal(item.text, 'A new message\nwith Unicode Ж');
      inbox.settle(item.id, true);
    } finally {
      endMock.mock.restore();
      writeHeadMock.mock.restore();
      timeoutMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. After clearing entry timer, the finite call deadline still bounds a stalled 202 reply and reports delivery_unconfirmed.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();

    let now = 30_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const origSetTimeout = globalThis.setTimeout;
    let triggerDeadline;
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (delay === 55_000 && !triggerDeadline) {
        triggerDeadline = () => { now += 5_100; fn(); };
        return origSetTimeout(() => {}, 60_000);
      }
      return origSetTimeout(fn, delay, ...rest);
    });
    const call = startCall({ deadlineMs: 55_000, startedAt: now });
    timeoutMock.mock.restore();

    const origWriteHead = ServerResponse.prototype.writeHead;
    const origEnd = ServerResponse.prototype.end;
    const writeHeadMock = t.mock.method(ServerResponse.prototype, 'writeHead', function (status, ...rest) {
      if (status === 202) {
        this._hold202 = true;
        origSetTimeout(() => triggerDeadline(), 30);
        return this;
      }
      return origWriteHead.call(this, status, ...rest);
    });
    const endMock = t.mock.method(ServerResponse.prototype, 'end', function (...rest) {
      if (this._hold202) return this;
      return origEnd.apply(this, rest);
    });

    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          timeoutMs: 50_000,
          verify: async () => { now += 49_980; },
        }),
        error => error.reason === 'delivery_unconfirmed' && error.deliveryUnknown === true,
      );
    } finally {
      endMock.mock.restore();
      writeHeadMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. Without a finite deadline (or when remainingMs > timeoutMs), entry timer is NOT cleared and bounds a stalled 202 reply.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    const origWriteHead = ServerResponse.prototype.writeHead;
    const origEnd = ServerResponse.prototype.end;
    const writeHeadMock = t.mock.method(ServerResponse.prototype, 'writeHead', function (status, ...rest) {
      if (status === 202) { this._hold202 = true; return this; }
      return origWriteHead.call(this, status, ...rest);
    });
    const endMock = t.mock.method(ServerResponse.prototype, 'end', function (...rest) {
      if (this._hold202) return this;
      return origEnd.apply(this, rest);
    });
    const call = startCall({ deadlineMs: 55_000 });
    try {
      await assert.rejects(
        f.send({ signal: call.signal, timeoutMs: 80 }),
        error => error.reason === 'delivery_unconfirmed' && error.deliveryUnknown === true,
      );
    } finally {
      call.dispose();
      endMock.mock.restore();
      writeHeadMock.mock.restore();
    }
  }
});

test('R13 [C5 P2-2]: createClaudeModInbox.take omits POLL_MS timer when deadlineBinding and reports CallDeadlineError on expiry', async t => {
  // 1. When deadlineOf(signal) !== undefined && rem <= POLL_MS, take() arms no local timer and rejects with CallDeadlineError when signal aborts.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    let now = 40_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 250.4, startedAt: now });

    const origSetTimeout = globalThis.setTimeout;
    const takeDelays = [];
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      takeDelays.push(delay);
      return origSetTimeout(fn, delay, ...rest);
    });
    const keepAlive = origSetTimeout(() => {}, 5_000);
    try {
      const taking = inbox.take({ signal: call.signal });
      const rejected = assert.rejects(
        taking,
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      // Let ready() microtasks and abort-listener registration complete deterministically.
      await new Promise(setImmediate);
      assert.deepEqual(takeDelays, [], 'deadlineBinding take() must not arm a local POLL_MS or floored deadline timer');
      now += 300;
      await rejected;
    } finally {
      clearTimeout(keepAlive);
      timeoutMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. When rem > POLL_MS, take() arms POLL_MS; normal poll returns null, while monotonic expiry before POLL_MS fires rejects with CallDeadlineError.
  {
    const f = fixture(t), inbox = f.open();
    await inbox.ready();
    let now = 50_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 20_000, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    let pollDelaySeen = 0;
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (delay === 8_000) {
        const pollIndex = ++pollDelaySeen;
        return origSetTimeout(() => {
          if (pollIndex === 2) now += 25_000;
          fn();
        }, 15);
      }
      return origSetTimeout(fn, delay, ...rest);
    });
    try {
      // Case 2a: POLL_MS fires with remainingMs(signal) > 0 -> resolves null.
      assert.equal(await inbox.take({ signal: call.signal }), null);
      assert.equal(pollDelaySeen, 1);

      // Case 2b: Monotonic clock jumps past deadline before POLL_MS fires (signal.aborted still false) -> rejects with CallDeadlineError.
      await assert.rejects(
        inbox.take({ signal: call.signal }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.equal(pollDelaySeen, 2);
    } finally {
      timeoutMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R13 [C5 P2-3]: sendToClaudeMod throws CallDeadlineError immediately after registration() exhausts monotonic deadline without opening TLS', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Transient retry inside registration() exhausts monotonic deadline while signal.aborted is still false -> no https.request.
  {
    let now = 70_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 200, startedAt: now });
    const origOpen = fs.openSync;
    const origWait = Atomics.wait;
    let retried = false;
    const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === f.registration && !retried) {
        retried = true;
        throw Object.assign(new Error('transient registration lock'), { code: 'EBUSY' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    const waitMock = t.mock.method(Atomics, 'wait', () => {
      // Simulate synchronous Atomics.wait consuming > deadlineMs without yielding to event loop timers.
      now += 500;
      return 'timed-out';
    });
    let tlsRequests = 0;
    const reqMock = t.mock.method(https, 'request', () => {
      tlsRequests++;
      assert.fail('sendToClaudeMod must never open a TLS request after registration() exhausted the deadline');
    });
    try {
      await assert.rejects(
        f.send({ signal: call.signal }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.equal(retried, true);
      assert.equal(tlsRequests, 0);
    } finally {
      reqMock.mock.restore();
      waitMock.mock.restore();
      openMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. Even if registration() returns null after exhausting monotonic deadline, sendToClaudeMod throws CallDeadlineError rather than returning null.
  {
    let now = 80_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 200, startedAt: now });
    const origLstat = fs.lstatSync;
    const lstatMock = t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (file === f.registration) {
        now += 500;
        throw Object.assign(new Error('missing after deadline'), { code: 'ENOENT' });
      }
      return origLstat.call(fs, file, ...rest);
    });
    try {
      await assert.rejects(
        f.send({ signal: call.signal }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
    } finally {
      lstatMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R14 [C5 P2-2]: sendToClaudeMod caps registration() Atomics.wait retries to remainingMs(signal) and throws CallDeadlineError instead of badState at entry and post-verify reread', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();

  // 1. Entry registration() under persistent EBUSY stops at remainingMs(signal) and throws CallDeadlineError (not state_unavailable) without opening TLS.
  {
    let now = 90_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 35.4, startedAt: now });
    const origOpen = fs.openSync;
    const waitDurations = [];
    const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === f.registration) {
        throw Object.assign(new Error('persistent entry registration lock'), { code: 'EBUSY' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    const waitMock = t.mock.method(Atomics, 'wait', (_arr, _idx, _val, timeout) => {
      waitDurations.push(timeout);
      now += timeout;
      return 'timed-out';
    });
    const reqMock = t.mock.method(https, 'request', () => {
      assert.fail('sendToClaudeMod must not open TLS after entry registration() exhausted deadline');
    });
    try {
      await assert.rejects(
        f.send({ signal: call.signal }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      const totalWait = waitDurations.reduce((sum, ms) => sum + ms, 0);
      assert.ok(waitDurations.length > 0 && totalWait <= 40,
        `entry registration() retries must stay within tight deadline (35.4ms), waited ${totalWait}ms (${JSON.stringify(waitDurations)})`);
    } finally {
      reqMock.mock.restore();
      waitMock.mock.restore();
      openMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. Post-verify registration() reread under persistent EBUSY stops at remainingMs(signal) and throws CallDeadlineError without writing the body.
  {
    let now = 100_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    inbox.renew();
    const call = startCall({ deadlineMs: 10_000, startedAt: now });
    const origOpen = fs.openSync;
    const waitDurations = [];
    let busyOnReread = false;
    let verifyRan = false;
    const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (busyOnReread && file === f.registration) {
        throw Object.assign(new Error('persistent reread registration lock'), { code: 'EBUSY' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    const waitMock = t.mock.method(Atomics, 'wait', (_arr, _idx, _val, timeout) => {
      waitDurations.push(timeout);
      now += timeout;
      return 'timed-out';
    });
    try {
      await assert.rejects(
        f.send({
          signal: call.signal,
          verify: async () => {
            verifyRan = true;
            now += 9_965;
            busyOnReread = true;
          },
        }),
        error => error instanceof CallDeadlineError && error.code === 'BRIDGE_DEADLINE' && error.reason === 'deadline',
      );
      assert.equal(verifyRan, true, 'verify() must run before testing post-verify registration() reread');
      const totalWait = waitDurations.reduce((sum, ms) => sum + ms, 0);
      assert.ok(waitDurations.length > 0 && totalWait <= 40,
        `post-verify registration() retries must stay within remaining 35ms, waited ${totalWait}ms (${JSON.stringify(waitDurations)})`);
      assert.equal(inbox.hasPending(), false, 'message body must not be written when reread exhausts deadline');
    } finally {
      waitMock.mock.restore();
      openMock.mock.restore();
      call.dispose();
      nowMock.mock.restore();
    }
  }
});
