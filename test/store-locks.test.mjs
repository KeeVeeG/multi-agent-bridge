import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { createSession, processAlive, readSession, updateSession, readMacProcessStart, macLockOwnerAlive, withStateLock, withStateLockAsync } from '../lib/store.mjs';
import { inspectStateLocks } from '../lib/state-lock.mjs';
import { readProcessStart, stopProcessProbe } from '../lib/providers/claude/process.mjs';
import { CallDeadlineError, cancelledError, deadlineOf, startCall } from '../lib/call-time.mjs';
import { nativeFixture as fixture } from './native-helpers.mjs';

const storeUrl = new URL('../lib/store.mjs', import.meta.url).href;
const DEAD_PID = 2_147_483_647;

function worker(t, script, args, { watchdogMs = 15_000, observe } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let readyResolve;
  let readyReject;
  let isReady = false;
  let watchdogFired = false;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => {
      const category = watchdogFired ? 'watchdog' : spawnError ? 'spawn' : signal ? 'signal' : code === 0 ? 'ok' : 'exit';
      observe?.(`close-${category}`);
      if (!isReady) readyReject(new Error(`Worker closed before ready (${category})`));
      resolve({ code });
    });
  });
  child.stdout.setEncoding('utf8');
  child.stderr.resume();
  child.stdout.on('data', text => {
    if (isReady) return;
    stdout += text;
    if (stdout === 'ready\n') { isReady = true; observe?.('ready'); readyResolve(); }
  });
  const watchdog = setTimeout(() => { watchdogFired = true; child.kill(); }, watchdogMs);
  closed.then(() => clearTimeout(watchdog));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return { ready, closed };
}

test('simultaneous crash recovery never unlinks a replacement lock or loses updates', { timeout: 30_000 }, async t => {
  assert.equal(processAlive(DEAD_PID), false);
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'contended-recovery' });
  const lock = path.join(session.dir, 'state.lock');
  const gate = path.join(setup.root, 'start');
  const sentinel = path.join(setup.root, 'critical-section');
  fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
  const script = `
    import fs from 'node:fs';
    import { performance } from 'node:perf_hooks';
    import { loadSession, updateSession } from ${JSON.stringify(storeUrl)};
    const [stateDir, sessionKey, gate, sentinel, lock] = process.argv.slice(1);
    const session = loadSession({ stateDir, sessionKey });
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    // Keep live-PID and token comparison in the real lock protocol, without
    // starting competing PowerShell processes for creation tokens. The reused-PID
    // test below separately exercises the native Windows creation-time check.
    const identity = process.platform === 'win32'
      ? { probe: pid => String(133_700_000_000_000_000n + BigInt(pid) * 10_000n) } : {};
    const originalOpen = fs.openSync;
    let firstStaleRead = true;
    fs.openSync = function(file, ...args) {
      const fd = originalOpen.call(this, file, ...args);
      // Every worker must have captured the stale bytes before any can recover.
      if (firstStaleRead && file === lock && fs.readFileSync(lock, 'utf8').includes('dead-owner')) {
        firstStaleRead = false;
        fs.writeSync(1, 'ready\\n');
        while (!fs.existsSync(gate)) Atomics.wait(sleeper, 0, 0, 5);
      }
      return fd;
    };
    const deadline = performance.now() + 20_000;
    for (let count = 0; count < 25; count++) {
      for (;;) {
        let callbackStarted = false;
        try {
          updateSession(session, state => {
            callbackStarted = true;
            fs.writeFileSync(sentinel, String(process.pid), { flag: 'wx' });
            try {
              Atomics.wait(sleeper, 0, 0, 2);
              state.counter = (state.counter ?? 0) + 1;
            } finally { fs.unlinkSync(sentinel); }
          }, identity);
          break;
        } catch (error) {
          // The documented busy-acquisition rejection occurs before callback.
          // Retry that exact case under the overall stress budget; never replay
          // a callback, a state-write failure, or a broken critical section.
          if (callbackStarted || error.reason !== 'state_busy' || performance.now() >= deadline) throw error;
          Atomics.wait(sleeper, 0, 0, 10);
        }
      }
    }
  `;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const workers = Array.from({ length: 8 }, (_, index) => worker(t, script, [setup.stateDir, session.key, gate, sentinel, lock], {
    watchdogMs: 25_000,
    observe: event => t.diagnostic(`C5 lock w${index + 1} ${event} ${elapsed()}ms`),
  }));
  await Promise.all(workers.map(item => item.ready));
  fs.writeFileSync(gate, 'go');
  t.diagnostic(`C5 lock gate 8 ${elapsed()}ms`);
  const results = await Promise.all(workers.map(item => item.closed));
  assert.equal(results.filter(result => result.code === 0).length, 8);
  const count = readSession(session).counter;
  const remaining = [sentinel, lock, `${lock}.recovery`].filter(file => fs.existsSync(file)).length;
  t.diagnostic(`C5 lock updates ${Number.isSafeInteger(count) ? count : 'unknown'} remaining ${remaining}`);
  assert.ok(count === 200, 'All 200 updates must be present');
  assert.equal(remaining, 0, 'critical section sentinel and both lock files must be gone');
});

test('a crash around atomic lock publication leaves either no lock or a recoverable complete lock', async t => {
  for (const phase of ['before-link', 'after-link']) {
    await t.test(phase, async sub => {
      const setup = await fixture(sub);
      const session = createSession({ ...setup, threadId: phase });
      const lock = path.join(session.dir, 'state.lock');
      const child = worker(sub, `
        import fs from 'node:fs';
        import { loadSession, updateSession } from ${JSON.stringify(storeUrl)};
        const [stateDir, sessionKey, lock, phase] = process.argv.slice(1);
        const original = fs.linkSync;
        fs.linkSync = (source, destination) => {
          if (destination === lock) {
            if (phase === 'after-link') original(source, destination);
            process.exit(phase === 'after-link' ? 38 : 37);
          }
          return original(source, destination);
        };
        fs.writeSync(1, 'ready\\n');
        updateSession(loadSession({ stateDir, sessionKey }), state => { state.unexpected = true; });
      `, [setup.stateDir, session.key, lock, phase]);
      await child.ready;
      const result = await child.closed;
      assert.equal(result.code, phase === 'after-link' ? 38 : 37);
      assert.equal(fs.existsSync(lock), phase === 'after-link');
      if (phase === 'after-link') assert.doesNotThrow(() => JSON.parse(fs.readFileSync(lock, 'utf8')));
      updateSession(session, state => { state.recovered = true; });
      assert.equal(readSession(session).recovered, true);
      assert.equal(readSession(session).unexpected, undefined);
      assert.equal(fs.existsSync(lock), false);
    });
  }
});

test('a reused live PID does not keep a lock owned by an earlier process',
  { skip: process.platform !== 'win32' && 'Windows process creation identity is platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'reused-pid' });
    const lock = path.join(session.dir, 'state.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'earlier-process',
      createdAt: Date.now() - 2000, procStartMs: 1 }));
    updateSession(session, state => { state.recovered = true; });
    assert.equal(readSession(session).recovered, true);
    assert.equal(fs.existsSync(lock), false);
  });

test('macOS process creation probes use a fixed executable, locale, timezone, and bounded output', () => {
  const launches = [];
  const token = readMacProcessStart(123, { spawnImpl: (...args) => {
    launches.push(args);
    return { status: 0, stdout: 'Thu Oct 15 07:08:09 2026\n' };
  } });
  assert.equal(token, '2026-10-15T07:08:09.000Z');
  assert.equal(launches[0][0], '/bin/ps');
  assert.deepEqual(launches[0][1], ['-p', '123', '-o', 'lstart=']);
  assert.equal(launches[0][2].env.LC_ALL, 'C');
  assert.equal(launches[0][2].env.TZ, 'UTC');
  assert.equal(launches[0][2].timeout, 1000);
  assert.equal(launches[0][2].maxBuffer, 16384);
  assert.equal(readMacProcessStart(123, { spawnImpl: () => ({ status: 0, stdout: '  Wed Jan  7 07:08:09 2026\n' }) }),
    '2026-01-07T07:08:09.000Z');
  for (const result of [
    { status: 1, stdout: 'Thu Oct 15 07:08:09 2026' },
    { status: 0, error: new Error('Timed out'), stdout: 'Thu Oct 15 07:08:09 2026' },
    { status: 0, stdout: '' }, { status: 0, stdout: 'jeu. oct. 15 07:08:09 2026' },
    { status: 0, stdout: 'Thu Oct 15 07:08:09 2026\nThu Oct 15 07:08:10 2026' },
    { status: 0, stdout: 'Thu Oct 15 99:08:09 2026' }, { status: 0, stdout: 123 },
  ]) assert.equal(readMacProcessStart(123, { spawnImpl: () => result }), null);
  assert.equal(readMacProcessStart(123, { spawnImpl: () => { throw new Error('spawn failed'); } }), null);
  for (const pid of [0, -1, '123', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readMacProcessStart(pid, { spawnImpl: () => assert.fail('Invalid PID must not spawn') }), null);
  }
});

test('macOS lock identity distinguishes PID reuse and conservatively retains an unverified live owner', () => {
  const oldStart = '2026-10-14T07:08:09.000Z';
  const newStart = '2026-10-15T07:08:09.000Z';
  const owner = { pid: 123, procStartUtc: oldStart, createdAt: Date.parse(oldStart) + 10000 };
  const options = { isAlive: () => true, readStart: () => oldStart };
  assert.equal(macLockOwnerAlive(owner, options), true);
  assert.equal(macLockOwnerAlive(owner, { ...options, readStart: () => newStart }), false);
  for (const actual of [null, undefined, '', 'unknown', '2026-02-31T07:08:09.000Z']) {
    assert.equal(macLockOwnerAlive(owner, { ...options, readStart: () => actual }), true);
  }
  assert.equal(macLockOwnerAlive(owner, { ...options, readStart: () => { throw new Error('Cannot inspect process'); } }), true);
  assert.equal(macLockOwnerAlive({ ...owner, procStartUtc: 'malformed' }, { ...options, readStart: () => newStart }), true);
  assert.equal(macLockOwnerAlive(owner, { isAlive: () => false, readStart: () => assert.fail('Dead PID needs no probe') }), false);
  assert.equal(macLockOwnerAlive({ pid: 0 }, { isAlive: () => assert.fail('Invalid PID needs no probe') }), false);
  let probes = 0;
  const changing = { ...options, readStart: () => ++probes === 1 ? oldStart : newStart };
  assert.equal(macLockOwnerAlive(owner, changing), true);
  assert.equal(macLockOwnerAlive(owner, changing), false, 'foreign PID identity must be reprobed before stale recovery');
});

test('legacy macOS locks never disprove a live PID with a wall timestamp alone', () => {
  const started = '2026-10-15T07:08:09.000Z';
  const startMs = Date.parse(started);
  const options = { isAlive: () => true, readStart: () => started };
  for (const createdAt of [startMs - 3_600_000, startMs - 6000, startMs, startMs + 3_600_000, undefined, null, 'earlier', -1]) {
    assert.equal(macLockOwnerAlive({ pid: 123, createdAt }, options), true, `createdAt: ${createdAt}`);
  }
  assert.equal(macLockOwnerAlive({ pid: 123, createdAt: startMs + 3_600_000 }, { ...options, isAlive: () => false }), false);
});

test('macOS locks persist actual creation identity and recover a prior incarnation of a live PID',
  { skip: process.platform !== 'darwin' && 'Requires the native macOS ps creation-time probe.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'mac-reused-pid' });
    const lock = path.join(session.dir, 'state.lock');
    const actual = readMacProcessStart(process.pid);
    assert.match(actual, /^\d{4}-\d{2}-\d{2}T/);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'earlier-process',
      procStartUtc: '1970-01-01T00:00:00.000Z', createdAt: Date.now() - 2000 }));
    updateSession(session, state => {
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).procStartUtc, actual);
      state.recovered = true;
    });
    assert.equal(fs.existsSync(lock), false);
    assert.equal(readSession(session).recovered, true);
  });

test('transient Windows sharing errors retry linking and reading the main lock',
  { skip: process.platform !== 'win32' && 'Windows sharing violations are platform-specific.' }, async t => {
    for (const phase of ['link', 'read']) {
      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        await t.test(`${phase}: ${code}`, async sub => {
          const setup = await fixture(sub);
          const session = createSession({ ...setup, threadId: `main-lock-${phase}-${code}` });
          const lock = path.join(session.dir, 'state.lock');
          if (phase === 'read') fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
          let attempts = 0;
          let callbacks = 0;
          if (phase === 'link') {
            const original = fs.linkSync;
            sub.mock.method(fs, 'linkSync', (source, destination) => {
              if (destination === lock && ++attempts <= 2) {
                throw Object.assign(new Error('Temporary main lock sharing violation'), { code });
              }
              return original(source, destination);
            });
          } else {
            const original = fs.openSync;
            sub.mock.method(fs, 'openSync', (file, ...args) => {
              if (file === lock && ++attempts <= 2) {
                throw Object.assign(new Error('Temporary main lock sharing violation'), { code });
              }
              return original(file, ...args);
            });
          }
          updateSession(session, state => { callbacks++; state.counter = (state.counter ?? 0) + 1; });
          assert.ok(attempts >= 3);
          assert.equal(callbacks, 1);
          assert.equal(readSession(session).counter, 1);
          assert.equal(fs.existsSync(lock), false);
        });
      }
    }
  });

test('an old live owner is waited for and never stolen', { timeout: 15_000 }, async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'live-owner' });
  const lock = path.join(session.dir, 'state.lock');
  const gate = path.join(setup.root, 'release-owner');
  const owner = worker(t, `
    import fs from 'node:fs';
    import { loadSession, updateSession } from ${JSON.stringify(storeUrl)};
    const [stateDir, sessionKey, gate, lock] = process.argv.slice(1);
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    updateSession(loadSession({ stateDir, sessionKey }), state => {
      const old = new Date(Date.now() - 120_000);
      fs.utimesSync(lock, old, old);
      fs.writeSync(1, 'ready\\n');
      while (!fs.existsSync(gate)) Atomics.wait(sleeper, 0, 0, 5);
      state.counter = (state.counter ?? 0) + 1;
    });
  `, [setup.stateDir, session.key, gate, lock]);
  await owner.ready;
  const originalLock = fs.readFileSync(lock, 'utf8');
  const contender = worker(t, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { loadSession, updateSession } from ${JSON.stringify(storeUrl)};
    const [stateDir, sessionKey, lock, expected] = process.argv.slice(1);
    const open = fs.openSync;
    let observations = 0;
    fs.openSync = (file, ...args) => {
      if (file === lock) {
        assert.equal(fs.readFileSync(lock, 'utf8'), expected);
        observations++;
      }
      return open(file, ...args);
    };
    assert.throws(() => updateSession(loadSession({ stateDir, sessionKey }),
      () => assert.fail('Contender entered a critical section held by the live owner'),
      { waitMs: 1, now: () => observations >= 2 ? 1 : 0 }), { reason: 'state_busy' });
    assert.ok(observations >= 2, 'Contender must retry against the known live lock');
    fs.writeSync(1, 'ready\\n');
  `, [setup.stateDir, session.key, lock, originalLock]);
  await contender.ready;
  const contended = await contender.closed;
  assert.equal(contended.code, 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), originalLock);
  fs.writeFileSync(gate, 'release');
  const released = await owner.closed;
  assert.equal(released.code, 0);
  updateSession(session, state => { state.counter = (state.counter ?? 0) + 1; });
  assert.equal(readSession(session).counter, 2);
});

function assertOfflineRecovery(error) {
  assert.match(error.message, /stop all bridge servers.*offline lock recovery steps/);
  assert.doesNotMatch(error.message, /\bbridge_doctor\b/, 'recovery cannot depend on the stopped server (EC06)');
  assert.doesNotMatch(error.message, /state\.(?:lock|json)\b/);
  return true;
}

test('a crashed recovery guard stops safely without removing either lock', async t => {
  assert.equal(processAlive(DEAD_PID), false);
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'interrupted-recovery' });
  const lock = path.join(session.dir, 'state.lock');
  const recovery = path.join(session.dir, 'state.lock.recovery');
  const staleLock = JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' });
  const staleRecovery = JSON.stringify({ pid: DEAD_PID, token: 'dead-recovery' });
  fs.writeFileSync(lock, staleLock);
  fs.writeFileSync(recovery, staleRecovery);
  assert.throws(() => updateSession(session, () => assert.fail('Crashed guard cannot grant ownership')), assertOfflineRecovery);
  assert.equal(fs.readFileSync(lock, 'utf8'), staleLock);
  assert.equal(fs.readFileSync(recovery, 'utf8'), staleRecovery);
  assert.equal(readSession(session).unexpected, undefined);
});

test('unverifiable lock metadata directs to offline recovery without changing locks or state', async t => {
  for (const target of ['main', 'recovery']) {
    for (const [format, invalid] of [['empty', ''], ['missing PID', '{"token":"unverified"}']]) {
      await t.test(`${target}: ${format}`, async sub => {
        const setup = await fixture(sub);
        const session = createSession({ ...setup, threadId: `invalid-${target}-${format}` });
        const lock = path.join(session.dir, 'state.lock');
        const recovery = path.join(session.dir, 'state.lock.recovery');
        const mainBytes = target === 'main' ? invalid : JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' });
        fs.writeFileSync(lock, mainBytes);
        if (target === 'recovery') fs.writeFileSync(recovery, invalid);
        const stateBefore = fs.readFileSync(session.stateFile, 'utf8');
        assert.throws(() => updateSession(session, () => assert.fail('Invalid lock cannot grant ownership')), assertOfflineRecovery);
        assert.equal(fs.readFileSync(lock, 'utf8'), mainBytes);
        if (target === 'recovery') assert.equal(fs.readFileSync(recovery, 'utf8'), invalid);
        else assert.equal(fs.existsSync(recovery), false);
        assert.equal(fs.readFileSync(session.stateFile, 'utf8'), stateBefore);
      });
    }
  }
});

test('Windows recovery-guard contention retries exclusive acquisition before removing a stale lock',
  { skip: process.platform !== 'win32' && 'Windows exclusive-create contention is platform-specific.' }, async t => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      await t.test(code, async sub => {
        const setup = await fixture(sub);
        const session = createSession({ ...setup, threadId: `guard-transient-${code}` });
        const lock = path.join(session.dir, 'state.lock');
        const recovery = path.join(session.dir, 'state.lock.recovery');
        const stale = JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' });
        fs.writeFileSync(lock, stale);
        const link = fs.linkSync;
        let attempts = 0;
        let callbacks = 0;
        sub.mock.method(fs, 'linkSync', (source, destination) => {
          if (destination === recovery) {
            attempts++;
            assert.equal(fs.readFileSync(lock, 'utf8'), stale, 'failed guard acquisition cannot remove the main lock');
            if (attempts <= 2) throw Object.assign(new Error('Temporary recovery guard contention'), { code });
          }
          return link(source, destination);
        });
        updateSession(session, state => { callbacks++; state.counter = (state.counter ?? 0) + 1; });
        assert.equal(attempts, 3);
        assert.equal(callbacks, 1);
        assert.equal(readSession(session).counter, 1);
        assert.equal(fs.existsSync(lock), false);
        assert.equal(fs.existsSync(recovery), false);
      });
    }
  });

test('transient Windows sharing errors while reading another recovery guard do not grant ownership',
  { skip: process.platform !== 'win32' && 'Windows sharing violations are platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'guard-read-transient' });
    const lock = path.join(session.dir, 'state.lock');
    const recovery = path.join(session.dir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    fs.writeFileSync(recovery, JSON.stringify({ pid: process.pid, token: 'other-guard' }));
    const open = fs.openSync;
    let reads = 0;
    let callbacks = 0;
    let otherGuardGone = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === recovery && !otherGuardGone) {
        reads++;
        assert.equal(fs.existsSync(lock), true, 'a failed guard read cannot remove the main lock');
        if (reads <= 2) throw Object.assign(new Error('Temporary guard read contention'), { code: 'EPERM' });
        fs.unlinkSync(recovery);
        otherGuardGone = true;
        throw Object.assign(new Error('Other guard finished'), { code: 'ENOENT' });
      }
      return open(file, ...args);
    });
    updateSession(session, state => { callbacks++; state.counter = (state.counter ?? 0) + 1; });
    assert.equal(reads, 3);
    assert.equal(callbacks, 1);
    assert.equal(readSession(session).counter, 1);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(recovery), false);
  });

test('transient Windows sharing errors under the recovery guard retry a fresh owner check and cleanup',
  { skip: process.platform !== 'win32' && 'Windows sharing violations are platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'guarded-recovery-transient' });
    const lock = path.join(session.dir, 'state.lock');
    const recovery = path.join(session.dir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    const open = fs.openSync;
    const unlink = fs.unlinkSync;
    let mainReads = 0;
    let mainUnlinks = 0;
    let guardUnlinks = 0;
    let callbacks = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lock) {
        mainReads++;
        if (mainReads === 2 || mainReads === 3) {
          throw Object.assign(new Error('Temporary guarded owner read contention'), { code: 'EPERM' });
        }
      }
      return open(file, ...args);
    });
    t.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (file === lock && ++mainUnlinks === 1) {
        throw Object.assign(new Error('Temporary stale lock unlink contention'), { code: 'EPERM' });
      }
      if (file === recovery && ++guardUnlinks === 1) {
        throw Object.assign(new Error('Temporary guard cleanup contention'), { code: 'EPERM' });
      }
      return unlink(file, ...args);
    });
    updateSession(session, state => { callbacks++; state.counter = (state.counter ?? 0) + 1; });
    assert.ok(mainReads >= 5);
    assert.ok(mainUnlinks >= 3);
    assert.equal(guardUnlinks, 2);
    assert.equal(callbacks, 1);
    assert.equal(readSession(session).counter, 1);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(recovery), false);
  });

test('transient Windows sharing errors during main lock release trigger a fresh token check',
  { skip: process.platform !== 'win32' && 'Windows sharing violations are platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'release-transient' });
    const lock = path.join(session.dir, 'state.lock');
    const open = fs.openSync;
    const unlink = fs.unlinkSync;
    let reads = 0;
    let unlinks = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lock && ++reads <= 2) {
        throw Object.assign(new Error('Temporary release read contention'), { code: 'EPERM' });
      }
      return open(file, ...args);
    });
    t.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (file === lock && ++unlinks === 1) {
        throw Object.assign(new Error('Temporary release unlink contention'), { code: 'EPERM' });
      }
      return unlink(file, ...args);
    });
    updateSession(session, state => { state.counter = (state.counter ?? 0) + 1; });
    assert.ok(reads >= 4);
    assert.equal(unlinks, 2);
    assert.equal(readSession(session).counter, 1);
    assert.equal(fs.existsSync(lock), false);
  });

test('release retry preserves a replacement main lock with a different token',
  { skip: process.platform !== 'win32' && 'Windows sharing violations are platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'release-replacement' });
    const lock = path.join(session.dir, 'state.lock');
    const replacement = JSON.stringify({ pid: process.pid, token: 'replacement-owner' });
    const unlink = fs.unlinkSync;
    let replaced = false;
    t.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (file === lock && !replaced) {
        replaced = true;
        fs.writeFileSync(lock, replacement);
        throw Object.assign(new Error('Lock changed while release was pending'), { code: 'EPERM' });
      }
      return unlink(file, ...args);
    });
    updateSession(session, state => { state.counter = (state.counter ?? 0) + 1; });
    assert.equal(replaced, true);
    assert.equal(fs.readFileSync(lock, 'utf8'), replacement);
    assert.equal(readSession(session).counter, 1);
  });

test('a non-transient recovery-guard error propagates once without removing a lock', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'guard-permanent' });
  const lock = path.join(session.dir, 'state.lock');
  const recovery = path.join(session.dir, 'state.lock.recovery');
  const stale = JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' });
  fs.writeFileSync(lock, stale);
  const link = fs.linkSync;
  const expected = Object.assign(new Error('Permanent guard creation failure'), { code: 'EIO' });
  let attempts = 0;
  t.mock.method(fs, 'linkSync', (source, destination) => {
    if (destination === recovery) { attempts++; throw expected; }
    return link(source, destination);
  });
  assert.throws(() => updateSession(session, state => { state.unexpected = true; }), error => error === expected);
  assert.equal(attempts, 1);
  assert.equal(fs.readFileSync(lock, 'utf8'), stale);
  assert.equal(fs.existsSync(recovery), false);
  assert.equal(readSession(session).unexpected, undefined);
});

test('persistent Windows recovery-guard contention stops at the existing deadline and preserves locks',
  { skip: process.platform !== 'win32' && 'Windows exclusive-create contention is platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'guard-deadline' });
    const lock = path.join(session.dir, 'state.lock');
    const recovery = path.join(session.dir, 'state.lock.recovery');
    const stale = JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' });
    fs.writeFileSync(lock, stale);
    const link = fs.linkSync;
    const expected = Object.assign(new Error('Recovery guard remains busy'), { code: 'EPERM' });
    let attempts = 0;
    let elapsed = 0;
    t.mock.method(fs, 'linkSync', (source, destination) => {
      if (destination === recovery) {
        attempts++;
        elapsed += 1000;
        throw expected;
      }
      return link(source, destination);
    });
    assert.throws(() => updateSession(session, () => assert.fail('A failed guard cannot grant ownership'),
      { now: () => elapsed, waitMs: 5000 }), error => error === expected);
    assert.equal(attempts, 5);
    assert.equal(fs.readFileSync(lock, 'utf8'), stale);
    assert.equal(fs.existsSync(recovery), false);
    assert.equal(readSession(session).unexpected, undefined);
  });

test('recovery rechecks the main owner after acquiring the guard', async t => {
  const setup = await fixture(t);
  const session = createSession({ ...setup, threadId: 'guard-acquired-replacement' });
  const lock = path.join(session.dir, 'state.lock');
  const recovery = path.join(session.dir, 'state.lock.recovery');
  fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
  const live = JSON.stringify({ pid: process.pid, token: 'live-replacement' });
  const stateBefore = fs.readFileSync(session.stateFile, 'utf8');
  const link = fs.linkSync;
  const unlink = fs.unlinkSync;
  let replacements = 0;
  let lockUnlinks = 0;
  let elapsed = 0;
  t.mock.method(fs, 'linkSync', (source, destination) => {
    link(source, destination);
    if (destination === recovery) {
      replacements++;
      fs.writeFileSync(lock, live);
    }
  });
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === lock) lockUnlinks++;
    unlink(file);
    // Leave enough budget to recheck ownership while the guard is held.
    if (file === recovery) elapsed = 1;
  });
  assert.throws(() => updateSession(session, () => assert.fail('A live replacement cannot grant ownership'),
    { now: () => elapsed, waitMs: 1 }), { reason: 'state_busy' });
  assert.equal(replacements, 1, 'The replacement must occur after taking the recovery guard');
  assert.equal(lockUnlinks, 0, 'The live replacement must never be unlinked');
  assert.equal(fs.readFileSync(lock, 'utf8'), live);
  assert.equal(fs.existsSync(recovery), false);
  assert.equal(fs.readFileSync(session.stateFile, 'utf8'), stateBefore);
});

test('recovery retry rereads ownership and never removes a live replacement lock',
  { skip: process.platform !== 'win32' && 'Windows exclusive-create contention is platform-specific.' }, async t => {
    const setup = await fixture(t);
    const session = createSession({ ...setup, threadId: 'guard-live-replacement' });
    const lock = path.join(session.dir, 'state.lock');
    const recovery = path.join(session.dir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'old-owner' }));
    const live = JSON.stringify({ pid: process.pid, token: 'live-replacement' });
    const link = fs.linkSync;
    const open = fs.openSync;
    let attempts = 0;
    let elapsed = 0;
    t.mock.method(fs, 'linkSync', (source, destination) => {
      if (destination === recovery) {
        attempts++;
        assert.equal(attempts, 1, 'Retry must reread the main lock before attempting recovery again');
        fs.writeFileSync(lock, live);
        throw Object.assign(new Error('Guard creation raced with another owner'), { code: 'EPERM' });
      }
      return link(source, destination);
    });
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lock && fs.readFileSync(lock, 'utf8') === live) elapsed = 1;
      return open(file, ...args);
    });
    assert.throws(() => updateSession(session, () => assert.fail('A live replacement cannot grant ownership'),
      { now: () => elapsed, waitMs: 1 }), { reason: 'state_busy' });
    assert.equal(attempts, 1);
    assert.equal(fs.readFileSync(lock, 'utf8'), live);
    assert.equal(fs.existsSync(recovery), false);
    assert.equal(readSession(session).unexpected, undefined);
  });

test('C4-P1#2: state lock refuses a symlink or NTFS junction directory without leaking state.lock in the target', async t => {
  const setup = await fixture(t);
  const realTarget = path.join(setup.root, 'real-target');
  const linkDir = path.join(setup.root, 'link-lock-dir');
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => withStateLock(linkDir, () => assert.fail('must not enter symlink lock directory')),
    { reason: 'state_unavailable' },
  );
  await assert.rejects(
    withStateLockAsync(linkDir, () => assert.fail('must not enter symlink lock directory')),
    { reason: 'state_unavailable' },
  );
  assert.equal(fs.existsSync(path.join(realTarget, 'state.lock')), false, 'must not leak state.lock into symlink target');
  assert.equal(fs.existsSync(path.join(realTarget, 'state.lock.recovery')), false);
});

test('sync locks bound a cold process query and back off after a failed launch', { skip: process.platform !== 'win32' }, async t => {
  const { root } = await fixture(t);
  const timeouts = [];
  const probe = t.mock.method(childProcess, 'spawnSync', (_cmd, _args, options) => {
    timeouts.push(options.timeout);
    return { status: null, error: Object.assign(new Error('busy'), { code: 'ETIMEDOUT' }) };
  });
  syncBuiltinESMExports();
  try {
    const cold = await import('../lib/state-lock.mjs?sync-cold');
    for (const dir of ['one', 'two', 'three']) {
      assert.equal(cold.withStateLock(path.join(root, dir), () => 'ok', { waitMs: 300 }), 'ok');
    }
    assert.equal(timeouts.length, 1, 'a failed cold launch must not repeat on every lock');
    assert.ok(timeouts[0] > 0 && timeouts[0] <= 300);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('C4-P1#3a: same-process lock contention uses cached ownStart without spawning PowerShell or ps', {
  skip: !['win32', 'darwin'].includes(process.platform),
  timeout: 20_000,
}, async t => {
  const setup = await fixture(t);
  const lockDir = path.join(setup.root, 'same-proc-contention');
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    const origSpawn = childProcess.spawn;
    const origSpawnSync = childProcess.spawnSync;
    const origExecFile = childProcess.execFile;
    let spawns = 0;
    childProcess.spawn = (...args) => { spawns++; return origSpawn(...args); };
    childProcess.spawnSync = (...args) => { spawns++; return origSpawnSync(...args); };
    childProcess.execFile = (...args) => { spawns++; return origExecFile(...args); };
    syncBuiltinESMExports();
    const { withStateLockAsync } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
    const dir = process.argv[1];
    // Warm ownStart on first lock acquisition.
    await withStateLockAsync(dir, async () => {});
    const spawnsAfterWarm = spawns;
    // Now contend on the same lock inside this process: alive() must short-circuit via cached ownStart.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let entered;
    const holding = new Promise(resolve => { entered = resolve; });
    const first = withStateLockAsync(dir, async () => { entered(); await gate; });
    await holding;
    const second = withStateLockAsync(dir, async () => 'acquired');
    await delay(120);
    release();
    await first;
    assert.equal(await second, 'acquired');
    assert.equal(spawns, spawnsAfterWarm, 'same-process contention must spawn zero child processes');
    fs.writeSync(1, 'ready\\n');
  `;
  const child = worker(t, script, [lockDir], { watchdogMs: 15_000 });
  await child.ready;
  const result = await child.closed;
  assert.equal(result.code, 0);
});

test('a stalled foreign PID probe cannot delay acquisition after the owner releases its lock', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
  const { root } = await fixture(t);
  const lock = path.join(root, 'state.lock');
  const identity = { procStartFt: '133700000000000100', procStartUtc: '2026-10-15T07:08:09.000Z' };
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, token: 'foreign', ...identity }));
  let probes = 0, released = false, stalled = true, timeout;
  t.after(() => clearTimeout(timeout));
  const probe = pid => {
    if (pid === process.pid) return null;
    ++probes;
    return new Promise(resolve => {
      setTimeout(() => {
        fs.unlinkSync(lock);
        released = true;
        timeout = setTimeout(() => { stalled = false; resolve(null); }, 1000);
      }, 30);
    });
  };
  await withStateLockAsync(root, () => {
    assert.deepEqual([probes, released, stalled], [1, true, true]);
    assert.equal(JSON.parse(fs.readFileSync(lock)).pid, process.pid);
  }, { probe });
  assert.equal(fs.existsSync(lock), false);
});

test('C4-P1#3b: foreign live owner throttles repeated start-time probes to 500ms while preserving guard re-verification', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
  const setup = await fixture(t);
  const lockDir = path.join(setup.root, 'foreign-throttle');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, 'state.lock');
  const startField = process.platform === 'win32'
    ? { procStartFt: '133700000000000100' }
    : { procStartUtc: '2026-10-15T07:08:09.000Z' };
  const liveToken = process.platform === 'win32' ? '133700000000000100' : '2026-10-15T07:08:09.000Z';
  const staleToken = process.platform === 'win32' ? '133700000000000999' : '2026-10-16T07:08:09.000Z';
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, token: 'foreign-live', createdAt: Date.now(), ...startField }));

  let clock = 0;
  let probes = 0;
  const origOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === lockFile) clock += 50;
    return origOpen(file, ...args);
  });
  await assert.rejects(
    withStateLockAsync(lockDir, () => assert.fail('must not steal live foreign lock'), {
      waitMs: 1200,
      now: () => clock,
      probe: pid => {
        if (pid === process.ppid) probes++;
        return liveToken;
      },
    }),
    { reason: 'state_busy' },
  );
  // Across ~24 iterations spanning 1200ms, 500ms throttling keeps foreign probes <= 4 instead of ~23.
  assert.ok(probes >= 2 && probes <= 4, `expected 2-4 throttled foreign probes over 1200ms, got ${probes}`);

  // When probe reports PID reuse, stale takeover STILL re-verifies inside the recovery guard!
  let guardProbes = 0;
  fs.openSync.mock.restore();
  await withStateLockAsync(lockDir, () => 'taken', {
    probe: pid => {
      if (pid === process.ppid) guardProbes++;
      return staleToken;
    },
  });
  assert.ok(guardProbes >= 2, `stale takeover must re-verify inside guard (got ${guardProbes} probes)`);
});

test('C4-P1#3c: cold-start shared ownStart warmup does not kill slow PowerShell helper and never blocks settlement', {
  skip: process.platform !== 'win32',
  timeout: 20_000,
}, async t => {
  const setup = await fixture(t);
  const slowHelper = path.join(setup.root, 'slow-ps-helper.mjs');
  fs.writeFileSync(slowHelper, `
    import { createInterface } from 'node:readline';
    setTimeout(() => {
      process.stdout.write('R\\n');
      createInterface({ input: process.stdin }).on('line', () => {
        process.stdout.write('S:133700000000000042\\n');
      });
    }, 1800);
  `);
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    import { performance } from 'node:perf_hooks';
    const [root, helperFile] = process.argv.slice(1);
    const origSpawn = childProcess.spawn;
    let helperSpawns = 0;
    let helperKills = 0;
    let answered;
    const firstAnswer = new Promise(resolve => { answered = resolve; });
    childProcess.spawn = (command, args, options) => {
      if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
        helperSpawns++;
        const child = origSpawn(process.execPath, [helperFile], options);
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('S:133700000000000042')) setImmediate(answered);
        });
        const origKill = child.kill.bind(child);
        child.kill = (...kargs) => { helperKills++; return origKill(...kargs); };
        return child;
      }
      return origSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const { withStateLockAsync } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
    const { startCall, waitForSettlement } = await import(${JSON.stringify(new URL('../lib/call-time.mjs', import.meta.url).href)});
    const { stopProcessProbe } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
    const d1 = path.join(root, 'd1'), d2 = path.join(root, 'd2'), d3 = path.join(root, 'd3');
    try {
      // 1. First uncontended lock bounds cold-start wait without killing the booting helper.
      const t1 = performance.now();
      await withStateLockAsync(d1, async () => {});
      const firstMs = performance.now() - t1;
      assert.ok(firstMs < 1750, 'first lock wait must stay bounded, took ' + Math.round(firstMs) + 'ms');
      assert.equal(helperSpawns, 1);
      assert.equal(helperKills, 0, 'caller wait timeout must never kill the shared warmup helper');

      // 2. Follow-up settlement lock while helper is STILL booting finishes well inside 1000ms waitForSettlement!
      const call = startCall({ deadlineMs: 10_000 });
      try {
        const t2 = performance.now();
        const settled = await waitForSettlement(withStateLockAsync(d2, async () => 'settled'), call.signal);
        const settleMs = performance.now() - t2;
        assert.equal(settled, 'settled');
        assert.ok(settleMs < 500, 'settlement lock must cap warmup wait inside 1000ms budget, took ' + Math.round(settleMs) + 'ms');
        assert.equal(helperSpawns, 1);
        assert.equal(helperKills, 0);
      } finally { call.dispose(); }

      // 3. Once the single helper finishes booting, ownStart is cached for 0ms instant lock publication!
      // Cold process creation precedes the helper's own boot delay.
      await firstAnswer;
      let ownerToken;
      const t3 = performance.now();
      await withStateLockAsync(d3, async () => {
        ownerToken = JSON.parse(fs.readFileSync(path.join(d3, 'state.lock'), 'utf8')).procStartFt;
      });
      const thirdMs = performance.now() - t3;
      assert.equal(ownerToken, '133700000000000042');
      assert.ok(thirdMs < 200, 'cached ownStart acquisition must be instant, took ' + Math.round(thirdMs) + 'ms');
      assert.equal(helperSpawns, 1, 'exactly one helper spawned across all 3 locks');
      assert.equal(helperKills, 0, 'helper was never killed mid-boot');
    } finally {
      stopProcessProbe();
    }
    fs.writeSync(1, 'ready\\n');
  `;
  const child = worker(t, script, [setup.root, slowHelper], { watchdogMs: 15_000 });
  await child.ready;
  const result = await child.closed;
  assert.equal(result.code, 0);
});

test('R2-C4-P1#2: atomic lock handoff open/read races retry as LOCK_CHANGED past 500ms and valid reads reset incompleteUntil', async t => {
  // 1. Concurrent atomic lock handoff causing >500ms of read-phase races retries up to waitMs without throwing LOCK_INCOMPLETE.
  {
    const setup = await fixture(t);
    const lockDir = path.join(setup.root, 'lock-changed-retry');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'state.lock');
    const altFile = path.join(setup.root, 'alt-lock.json');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'holder-a', createdAt: Date.now() }));
    fs.writeFileSync(altFile, JSON.stringify({ pid: process.pid, token: 'holder-b', createdAt: Date.now() }));

    let clock = 0;
    let openCount = 0;
    const origLstat = fs.lstatSync;
    const origOpen = fs.openSync;
    let inLockRead = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        openCount++;
        clock += 100;
        inLockRead = true;
      }
      return origOpen(file, ...args);
    });
    t.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === lockFile && inLockRead) {
        inLockRead = false;
        if (openCount <= 7) return origLstat(altFile, opts);
        // Release after 700ms (> 500ms incomplete fuse) of concurrent handoffs.
        try { fs.unlinkSync(lockFile); } catch {}
      }
      return origLstat(file, opts);
    });
    const acquired = await withStateLockAsync(lockDir, () => 'acquired', { waitMs: 1500, now: () => clock });
    assert.equal(acquired, 'acquired');
    assert.ok(openCount >= 7, `expected >= 7 LOCK_CHANGED retries past 500ms, got ${openCount}`);
    fs.openSync.mock.restore();
    fs.lstatSync.mock.restore();

    // Persistent open/read races past waitMs report state_busy, never fatal LOCK_INCOMPLETE.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'holder-a', createdAt: Date.now() }));
    clock = 0;
    inLockRead = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) { clock += 150; inLockRead = true; }
      return origOpen(file, ...args);
    });
    t.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === lockFile && inLockRead) { inLockRead = false; return origLstat(altFile, opts); }
      return origLstat(file, opts);
    });
    await assert.rejects(
      withStateLockAsync(lockDir, () => assert.fail('must not acquire while racing'), { waitMs: 600, now: () => clock }),
      err => err.reason === 'state_busy' && err.code !== 'LOCK_INCOMPLETE',
    );
    fs.openSync.mock.restore();
    fs.lstatSync.mock.restore();
    try { fs.unlinkSync(lockFile); } catch {}
  }

  // 2. Valid readOwner(lock) resets incompleteUntil so a later transient incomplete lock after 500ms does not trip the old fuse.
  {
    const setup = await fixture(t);
    const lockDir = path.join(setup.root, 'incomplete-fuse-reset');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, ''); // Initial transient empty lock from legacy writer #1.

    let clock = 0;
    let reads = 0;
    const origOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        reads++;
        if (reads === 1) {
          // Read 1 sees empty file at t=0 -> sets incompleteUntil = 500.
          const fd = origOpen(file, ...args);
          fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'valid-owner', createdAt: Date.now() }));
          clock = 100;
          return fd;
        }
        if (reads === 2) {
          // Read 2 succeeds with valid owner at t=100 -> must reset incompleteUntil = undefined!
          const fd = origOpen(file, ...args);
          // Advance past the original 500ms fuse and inject a second transient empty lock.
          clock = 700;
          fs.writeFileSync(lockFile, '');
          return fd;
        }
        if (reads === 3) {
          // Read 3 sees second empty lock at t=700 -> fresh 500ms window (until 1200), NOT immediate throw!
          const fd = origOpen(file, ...args);
          clock = 800;
          fs.unlinkSync(lockFile);
          return fd;
        }
      }
      return origOpen(file, ...args);
    });
    let acquiredReads = 0;
    const acquired = await withStateLockAsync(lockDir, () => { acquiredReads = reads; return 'reset-ok'; }, { waitMs: 2000, now: () => clock });
    assert.equal(acquired, 'reset-ok');
    assert.equal(acquiredReads, 3, 'all 3 contention reads (empty -> valid -> second empty after 700ms) completed before acquisition');
  }
});

test('R2-C4-P2#6: sync withStateLock cleans its own pendingRelease main and guard tokens inside the wait loop', async t => {
  // 1. Main lock pendingRelease retried inside sync wait loop without deadlocking for waitMs.
  {
    const setup = await fixture(t);
    const lockDir = path.join(setup.root, 'sync-pending-main');
    const lockFile = path.join(lockDir, 'state.lock');
    const origUnlink = fs.unlinkSync;
    let denyCount = Infinity;
    t.mock.method(fs, 'unlinkSync', file => {
      if (file === lockFile && denyCount > 0) {
        denyCount--;
        throw Object.assign(new Error('temporary read-only'), { code: 'EROFS' });
      }
      return origUnlink(file);
    });
    assert.equal(withStateLock(lockDir, () => 'first'), 'first');
    assert.equal(fs.existsSync(lockFile), true, 'lock remains in pendingRelease');

    // Still fail once on pre-loop cleanup and once inside the loop, then succeed on 3rd attempt.
    denyCount = 2;
    const started = performance.now();
    const second = withStateLock(lockDir, () => 'second', { waitMs: 3000 });
    const elapsed = performance.now() - started;
    assert.equal(second, 'second');
    assert.ok(elapsed < 1000, `sync lock must recover quickly instead of deadlocking for waitMs, took ${Math.round(elapsed)}ms`);
    assert.equal(fs.existsSync(lockFile), false);
    fs.unlinkSync.mock.restore();
  }

  // 2. Recovery guard pendingRelease retried inside sync wait loop without deadlocking for waitMs.
  {
    const setup = await fixture(t);
    const lockDir = path.join(setup.root, 'sync-pending-guard');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'state.lock');
    const guardFile = path.join(lockDir, 'state.lock.recovery');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-main' }));
    const origUnlink = fs.unlinkSync;
    let denyLock = true;
    let denyGuardCount = Infinity;
    t.mock.method(fs, 'unlinkSync', file => {
      if (file === lockFile && denyLock) throw Object.assign(new Error('temporary read-only'), { code: 'EROFS' });
      if (file === guardFile && denyGuardCount > 0) {
        denyGuardCount--;
        throw Object.assign(new Error('temporary read-only guard'), { code: 'EROFS' });
      }
      return origUnlink(file);
    });
    assert.throws(() => withStateLock(lockDir, () => assert.fail('must fail on dead lock unlink')), { code: 'EROFS' });
    assert.equal(fs.existsSync(guardFile), true, 'guard remains in pendingRelease');

    // Allow dead lock unlink, fail guard cleanup on pre-loop + first in-loop check, then allow!
    denyLock = false;
    denyGuardCount = 2;
    const started = performance.now();
    const recovered = withStateLock(lockDir, () => 'recovered', { waitMs: 3000 });
    const elapsed = performance.now() - started;
    assert.equal(recovered, 'recovered');
    assert.ok(elapsed < 1000, `sync guard recovery must not deadlock for waitMs, took ${Math.round(elapsed)}ms`);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(guardFile), false);
  }
});

test('R2-C4-P2#7: injected probe bypasses cached module ownStart', {
  skip: !['win32', 'darwin'].includes(process.platform),
  timeout: 20_000,
}, async t => {
  const setup = await fixture(t);
  const customToken = process.platform === 'win32' ? '133700000000099999' : '2025-01-02T03:04:05.000Z';
  const fieldName = process.platform === 'win32' ? 'procStartFt' : 'procStartUtc';
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    const [root, customToken, fieldName] = process.argv.slice(1);
    if (process.platform === 'win32') {
      // This exercises cache selection. PowerShell startup can outlive
      // the first lock's deliberately bounded wait on a saturated host.
      const { testing } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
      testing.WindowsProcessHelper.prototype.query = async () => ({ start: '133700000000000042' });
    }
    const { withStateLockAsync } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
    const d1 = path.join(root, 'warm');
    const d2 = path.join(root, 'probed');
    const d3 = path.join(root, 'after');
    let cachedStart;
    await withStateLockAsync(d1, async () => {
      cachedStart = JSON.parse(fs.readFileSync(path.join(d1, 'state.lock'), 'utf8'))[fieldName];
    });
    assert.ok(cachedStart, 'first un-probed call must populate ownStart');
    assert.notEqual(cachedStart, customToken);

    let probeCalls = 0;
    let probedStart;
    await withStateLockAsync(d2, async () => {
      probedStart = JSON.parse(fs.readFileSync(path.join(d2, 'state.lock'), 'utf8'))[fieldName];
    }, { probe: pid => { if (pid === process.pid) probeCalls++; return customToken; } });
    assert.equal(probeCalls, 1, 'injected probe must be called even when ownStart cache is warm');
    assert.equal(probedStart, customToken, 'published lock must use injected probe start token');

    let afterStart;
    await withStateLockAsync(d3, async () => {
      afterStart = JSON.parse(fs.readFileSync(path.join(d3, 'state.lock'), 'utf8'))[fieldName];
    });
    assert.equal(afterStart, cachedStart, 'injected probe must not overwrite module ownStart cache');
    fs.writeSync(1, 'ready\\n');
  `;
  const child = worker(t, script, [setup.root, customToken, fieldName], { watchdogMs: 15_000 });
  await child.ready;
  const result = await child.closed;
  assert.equal(result.code, 0);
});

test('R3-C4-P2#1: inspectStateLocks propagates signal cancellation/deadline and retries transient LOCK_CHANGED and Windows sharing errors before warning', async t => {
  const expectedWarning = { status: 'warning', detail: 'The lock changed while it was inspected; retry bridge_doctor.' };

  await t.test('pre-aborted signal and expired deadline propagate instead of false fail', async sub => {
    const setup = await fixture(sub);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(inspectStateLocks(setup.root, { signal: controller.signal }), { code: 'ABORT_ERR' });

    const call = startCall({ deadlineMs: 0 });
    sub.after(() => call.dispose());
    await assert.rejects(inspectStateLocks(setup.root, { signal: call.signal }), { code: 'BRIDGE_DEADLINE' });
  });

  await t.test('mid-probe cancellation and deadline propagate instead of false fail', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const ownerFile = path.join(setup.root, 'state.lock');
    const guardFile = path.join(setup.root, 'state.lock.recovery');
    const startField = process.platform === 'win32'
      ? { procStartFt: '133700000000000123' }
      : { procStartUtc: '2026-10-15T07:08:09.000Z' };
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-owner', ...startField }));
    fs.writeFileSync(guardFile, JSON.stringify({ pid: process.pid, token: 'live-guard', ...startField }));

    // 1. Cancel during owner probe -> ABORT_ERR (even if probe returns null or throws).
    const c1 = new AbortController();
    await assert.rejects(
      inspectStateLocks(setup.root, { signal: c1.signal, probe: async () => { c1.abort(); return null; } }),
      { code: 'ABORT_ERR' },
    );

    // 2. Deadline expires during owner probe -> BRIDGE_DEADLINE.
    const normal = performance.now.bind(performance);
    let shift = 0;
    sub.mock.method(performance, 'now', () => normal() + shift);
    const call = startCall({ deadlineMs: 5000 });
    sub.after(() => call.dispose());
    await assert.rejects(
      inspectStateLocks(setup.root, { signal: call.signal, probe: async () => { shift = 6000; return null; } }),
      { code: 'BRIDGE_DEADLINE' },
    );
    performance.now.mock.restore();

    // 3. Cancel during guard probe -> ABORT_ERR.
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    const c2 = new AbortController();
    await assert.rejects(
      inspectStateLocks(setup.root, { signal: c2.signal, probe: async () => { c2.abort(); throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }); } }),
      { code: 'ABORT_ERR' },
    );
  });

  await t.test('transient LOCK_CHANGED retries and succeeds, while persistent LOCK_CHANGED downgrades to warning', async sub => {
    const setup = await fixture(sub);
    const ownerFile = path.join(setup.root, 'state.lock');
    const guardFile = path.join(setup.root, 'state.lock.recovery');
    const altFile = path.join(setup.root, 'alt-lock.json');
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-owner' }));
    fs.writeFileSync(altFile, JSON.stringify({ pid: process.pid, token: 'other-owner' }));
    const origLstat = fs.lstatSync;
    const fixedNow = performance.now();
    let clockOffset = 0;
    sub.mock.method(performance, 'now', () => fixedNow + clockOffset);

    // 1. Two LOCK_CHANGED races on ownerPath followed by a clean read -> succeeds (returns undefined).
    let ownerLstats = 0;
    let ownerOpens = 0;
    const origOpen = fs.openSync;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === ownerFile) ownerOpens++;
      return origOpen(file, ...args);
    });
    sub.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === ownerFile && opts?.bigint) {
        ownerLstats++;
        if (ownerLstats <= 2) return origLstat(altFile, opts);
      }
      return origLstat(file, opts);
    });
    assert.equal(await inspectStateLocks(setup.root), undefined);
    assert.equal(ownerOpens, 3, 'ownerPath should retry twice and succeed on 3rd attempt');
    assert.equal(ownerLstats, 4, '2 failed pre-open checks + before/after checks on 3rd attempt');
    fs.openSync.mock.restore();
    fs.lstatSync.mock.restore();

    // 2. Persistent LOCK_CHANGED on ownerPath across all 4 attempts -> warning (never fatal fail!).
    let ownerAttempts = 0;
    sub.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === ownerFile && opts?.bigint) {
        ownerAttempts++;
        return origLstat(altFile, opts);
      }
      return origLstat(file, opts);
    });
    assert.deepEqual(await inspectStateLocks(setup.root), expectedWarning);
    assert.equal(ownerAttempts, 4, 'ownerPath should retry up to 4 attempts before warning');
    fs.lstatSync.mock.restore();

    // 3. Persistent LOCK_CHANGED hitting the 300ms time budget stops early with warning.
    let timedAttempts = 0;
    sub.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === ownerFile && opts?.bigint) {
        timedAttempts++;
        clockOffset += 200;
        return origLstat(altFile, opts);
      }
      return origLstat(file, opts);
    });
    assert.deepEqual(await inspectStateLocks(setup.root), expectedWarning);
    assert.equal(timedAttempts, 2, 'time-bounded retry should stop once 300ms budget expires');
    fs.lstatSync.mock.restore();
    clockOffset = 0;

    // 4. Persistent LOCK_CHANGED on guardPath -> warning (never fatal fail!).
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    fs.writeFileSync(guardFile, JSON.stringify({ pid: process.pid, token: 'live-guard' }));
    let guardAttempts = 0;
    sub.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === guardFile && opts?.bigint) {
        guardAttempts++;
        return origLstat(altFile, opts);
      }
      return origLstat(file, opts);
    });
    assert.deepEqual(await inspectStateLocks(setup.root), expectedWarning);
    assert.equal(guardAttempts, 4, 'guardPath should retry up to 4 attempts before warning');
    fs.lstatSync.mock.restore();

    // 5. Persistent LOCK_CHANGED on post-probe ownerPath re-check -> warning (never fatal fail!).
    fs.writeFileSync(guardFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-guard' }));
    let ownerReads = 0;
    sub.mock.method(fs, 'lstatSync', (file, opts) => {
      if (file === ownerFile && opts?.bigint) {
        ownerReads++;
        if (ownerReads > 2) return origLstat(altFile, opts);
      }
      return origLstat(file, opts);
    });
    assert.deepEqual(await inspectStateLocks(setup.root), expectedWarning);
    fs.lstatSync.mock.restore();

    // 6. Genuinely corrupt lock JSON still fails immediately with offline lock recovery guidance.
    fs.writeFileSync(ownerFile, '{"token":"missing-pid"}');
    const corrupt = await inspectStateLocks(setup.root);
    assert.equal(corrupt.status, 'fail');
    assert.match(corrupt.detail, /offline lock recovery/);
  });

  await t.test('Windows sharing errors retry, downgrade to warning if persistent, and abort immediately on signal', {
    skip: process.platform !== 'win32' && 'Windows sharing errors are platform-specific.',
  }, async sub => {
    const setup = await fixture(sub);
    const ownerFile = path.join(setup.root, 'state.lock');
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-owner' }));
    const origOpen = fs.openSync;
    const fixedNow = performance.now();
    sub.mock.method(performance, 'now', () => fixedNow);

    // 1. Transient EBUSY retries and succeeds.
    let attempts = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === ownerFile && ++attempts <= 2) {
        throw Object.assign(new Error('Temporary sharing violation'), { code: 'EBUSY' });
      }
      return origOpen(file, ...args);
    });
    assert.equal(await inspectStateLocks(setup.root), undefined);
    assert.equal(attempts, 3);
    fs.openSync.mock.restore();

    // 2. Persistent EPERM downgrades to warning (never fatal fail!).
    attempts = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === ownerFile) {
        attempts++;
        throw Object.assign(new Error('Persistent sharing violation'), { code: 'EPERM' });
      }
      return origOpen(file, ...args);
    });
    assert.deepEqual(await inspectStateLocks(setup.root), expectedWarning);
    assert.equal(attempts, 4);
    fs.openSync.mock.restore();

    // 3. Aborting signal during retry backoff rejects immediately with ABORT_ERR.
    const controller = new AbortController();
    attempts = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === ownerFile) {
        attempts++;
        if (attempts === 1) setImmediate(() => controller.abort());
        throw Object.assign(new Error('Sharing violation while aborting'), { code: 'EBUSY' });
      }
      return origOpen(file, ...args);
    });
    await assert.rejects(inspectStateLocks(setup.root, { signal: controller.signal }), { code: 'ABORT_ERR' });
    assert.equal(attempts, 1, 'abort during retry delay must stop before further attempts');
  });
});

test('R9 C7-P1-1: transaction and inspectStateLocks re-verify both guard and lock after guardian liveness check before reporting LOCK_RECOVERY_INTERRUPTED', async t => {
  const startField = process.platform === 'win32'
    ? { procStartFt: '133700000000000100' }
    : { procStartUtc: '2026-10-15T07:08:09.000Z' };
  const mismatchToken = process.platform === 'win32'
    ? '133700000000000999'
    : '2026-10-16T07:08:09.000Z';

  await t.test('transaction retries when guardian finishes and removes guard and lock mid-probe', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const lock = path.join(setup.root, 'state.lock');
    const guard = path.join(setup.root, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guardian-1', ...startField }));

    let probed = 0;
    const got = await withStateLockAsync(setup.root, () => 'acquired-after-recovery', {
      probe: async pid => {
        if (pid === process.pid) return null;
        probed++;
        fs.unlinkSync(lock);
        fs.unlinkSync(guard);
        return mismatchToken;
      },
    });
    assert.equal(got, 'acquired-after-recovery');
    assert.equal(probed, 1);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(guard), false);
  });

  await t.test('transaction retries when guard is replaced mid-probe', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const lock = path.join(setup.root, 'state.lock');
    const guard = path.join(setup.root, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guardian-old', ...startField }));

    let probed = 0;
    const got = await withStateLockAsync(setup.root, () => 'acquired-after-guard-swap', {
      probe: async pid => {
        if (pid === process.pid) return null;
        probed++;
        if (probed === 1) {
          fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guardian-new', ...startField }));
          return mismatchToken;
        }
        fs.unlinkSync(lock);
        fs.unlinkSync(guard);
        return mismatchToken;
      },
    });
    assert.equal(got, 'acquired-after-guard-swap');
    assert.equal(probed, 2);
  });

  await t.test('transaction acquires when dead guard remains but lock becomes ENOENT mid-probe', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const lock = path.join(setup.root, 'state.lock');
    const guard = path.join(setup.root, 'state.lock.recovery');
    const orphanGuard = JSON.stringify({ pid: process.ppid, token: 'orphan-guard', ...startField });
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, orphanGuard);

    let probed = 0;
    const got = await withStateLockAsync(setup.root, () => 'acquired-past-orphan-guard', {
      probe: async pid => {
        if (pid === process.pid) return null;
        probed++;
        fs.unlinkSync(lock); // Guardian removed stale lock then exited leaving orphan guard.
        return mismatchToken;
      },
    });
    assert.equal(got, 'acquired-past-orphan-guard');
    assert.equal(probed, 1);
    assert.equal(fs.readFileSync(guard, 'utf8'), orphanGuard, 'orphan guard stays untouched');
    assert.equal(fs.existsSync(lock), false);
  });

  await t.test('transaction retries without LOCK_RECOVERY_INTERRUPTED when lock is replaced by a live owner mid-probe', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const lock = path.join(setup.root, 'state.lock');
    const guard = path.join(setup.root, 'state.lock.recovery');
    const liveLock = JSON.stringify({ pid: process.pid, token: 'live-replacement' });
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'dead-guard', ...startField }));

    let clock = 0;
    let swapped = false;
    await assert.rejects(
      withStateLockAsync(setup.root, () => assert.fail('must not enter while live replacement owns lock'), {
        waitMs: 50,
        now: () => (swapped ? (clock += 20) : 0),
        probe: async pid => {
          if (pid === process.pid) return null;
          swapped = true;
          fs.writeFileSync(lock, liveLock);
          return mismatchToken;
        },
      }),
      err => err.reason === 'state_busy' && err.code !== 'LOCK_RECOVERY_INTERRUPTED',
    );
    assert.equal(fs.readFileSync(lock, 'utf8'), liveLock);
  });

  await t.test('transaction retries transient LOCK_CHANGED on post-probe guard and lock re-reads', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    for (const failTarget of ['guard', 'lock']) {
      await sub.test(`LOCK_CHANGED on ${failTarget}`, async s => {
        const setup = await fixture(s);
        const lock = path.join(setup.root, 'state.lock');
        const guard = path.join(setup.root, 'state.lock.recovery');
        const alt = path.join(setup.root, 'alt.json');
        fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
        fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'dead-guard', ...startField }));
        fs.writeFileSync(alt, JSON.stringify({ pid: process.pid, token: 'alt-token' }));

        const origLstat = fs.lstatSync;
        let armed = false;
        let injected = false;
        const targetFile = failTarget === 'guard' ? guard : lock;
        s.mock.method(fs, 'lstatSync', (file, opts) => {
          if (armed && !injected && file === targetFile && opts?.bigint) {
            injected = true;
            // After triggering LOCK_CHANGED once, clear both files so the retry acquires cleanly.
            try { fs.unlinkSync(lock); } catch {}
            try { fs.unlinkSync(guard); } catch {}
            return origLstat(alt, opts);
          }
          return origLstat(file, opts);
        });
        const got = await withStateLockAsync(setup.root, () => `recovered-${failTarget}`, {
          probe: async pid => {
            if (pid === process.pid) return null;
            armed = true;
            return mismatchToken;
          },
        });
        assert.equal(got, `recovered-${failTarget}`);
        assert.equal(injected, true);
      });
    }
  });

  await t.test('transaction still throws LOCK_RECOVERY_INTERRUPTED when both guard and lock keep the same dead identities', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const setup = await fixture(sub);
    const lock = path.join(setup.root, 'state.lock');
    const guard = path.join(setup.root, 'state.lock.recovery');
    const deadLock = JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' });
    const deadGuard = JSON.stringify({ pid: process.ppid, token: 'dead-guard', ...startField });
    fs.writeFileSync(lock, deadLock);
    fs.writeFileSync(guard, deadGuard);

    await assert.rejects(
      withStateLockAsync(setup.root, () => assert.fail('must not acquire on genuinely interrupted recovery'), {
        probe: async pid => (pid === process.pid ? null : mismatchToken),
      }),
      { code: 'LOCK_RECOVERY_INTERRUPTED', reason: 'state_unavailable' },
    );
    assert.equal(fs.readFileSync(lock, 'utf8'), deadLock);
    assert.equal(fs.readFileSync(guard, 'utf8'), deadGuard);
  });

  await t.test('inspectStateLocks re-reads guardPath after prove(guard) for ENOENT, replacement, transient race, and unchanged dead guard', {
    skip: !['win32', 'darwin'].includes(process.platform),
  }, async sub => {
    const expectedWarning = { status: 'warning', detail: 'The lock changed while it was inspected; retry bridge_doctor.' };

    // 1. guardPath unlinked (ENOENT) while proving guard -> undefined (not fail).
    {
      const setup = await fixture(sub);
      const lock = path.join(setup.root, 'state.lock');
      const guard = path.join(setup.root, 'state.lock.recovery');
      fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
      fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guard-1', ...startField }));
      const res = await inspectStateLocks(setup.root, {
        probe: async () => { fs.unlinkSync(guard); return mismatchToken; },
      });
      assert.equal(res, undefined);
    }

    // 2. guardPath replaced while proving guard -> undefined (not fail).
    {
      const setup = await fixture(sub);
      const lock = path.join(setup.root, 'state.lock');
      const guard = path.join(setup.root, 'state.lock.recovery');
      fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
      fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guard-old', ...startField }));
      const res = await inspectStateLocks(setup.root, {
        probe: async () => {
          fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'guard-new' }));
          return mismatchToken;
        },
      });
      assert.equal(res, undefined);
    }

    // 3. guardPath hits persistent LOCK_CHANGED on post-probe re-read -> transient warning (not fail).
    {
      const setup = await fixture(sub);
      const lock = path.join(setup.root, 'state.lock');
      const guard = path.join(setup.root, 'state.lock.recovery');
      const alt = path.join(setup.root, 'alt-guard.json');
      fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
      fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guard-race', ...startField }));
      fs.writeFileSync(alt, JSON.stringify({ pid: process.pid, token: 'alt-guard' }));
      const origLstat = fs.lstatSync;
      let armed = false;
      sub.mock.method(fs, 'lstatSync', (file, opts) => {
        if (armed && file === guard && opts?.bigint) return origLstat(alt, opts);
        return origLstat(file, opts);
      });
      const res = await inspectStateLocks(setup.root, {
        probe: async () => { armed = true; return mismatchToken; },
      });
      assert.deepEqual(res, expectedWarning);
      fs.lstatSync.mock.restore();
    }

    // 4. Both lock and guard unchanged and dead -> fail with offline recovery guidance.
    {
      const setup = await fixture(sub);
      const lock = path.join(setup.root, 'state.lock');
      const guard = path.join(setup.root, 'state.lock.recovery');
      fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
      fs.writeFileSync(guard, JSON.stringify({ pid: process.ppid, token: 'guard-dead', ...startField }));
      const res = await inspectStateLocks(setup.root, { probe: async () => mismatchToken });
      assert.equal(res.status, 'fail');
      assert.match(res.detail, /Recovery was interrupted/);
    }
  });
});

test('R9 C7-P1-3: warmOwnStart, inspectStateLocks, and lock-policy asyncStart never kill singleton WindowsProcessHelper on timeout', {
  skip: process.platform !== 'win32',
  timeout: 20_000,
}, async t => {
  const setup = await fixture(t);
  const helperFile = path.join(setup.root, 'r9-slow-query-helper.mjs');
  fs.writeFileSync(helperFile, `
    import { createInterface } from 'node:readline';
    process.stdout.write('R\\n');
    createInterface({ input: process.stdin }).on('line', line => {
      const pid = Number(line.trim());
      // Fast answer for self warmup, 950ms answer for foreign PID so 750ms/250ms budgets expire mid-flight!
      const delayMs = pid === Number(process.argv[2]) ? 10 : 950;
      setTimeout(() => {
        process.stdout.write('S:1337000000' + String(pid).padStart(8, '0') + '\\n');
      }, delayMs);
    });
  `);
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const [root, helperFile] = process.argv.slice(1);
    const origSpawn = childProcess.spawn;
    let helperSpawns = 0;
    let helperKills = 0;
    let helperPid = null;
    childProcess.spawn = (command, args, options) => {
      if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
        helperSpawns++;
        const child = origSpawn(process.execPath, [helperFile, String(process.pid)], options);
        helperPid = child.pid;
        const origKill = child.kill.bind(child);
        child.kill = (...kargs) => { helperKills++; return origKill(...kargs); };
        return child;
      }
      return origSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const { testing, readProcessStart, stopProcessProbe } = await import(${JSON.stringify(new URL('../lib/providers/claude/process.mjs', import.meta.url).href)});
    const observedKillOnAbort = [];
    const origQuery = testing.WindowsProcessHelper.prototype.query;
    testing.WindowsProcessHelper.prototype.query = function(pid, signal, opts) {
      observedKillOnAbort.push({ pid, killOnAbort: opts?.killOnAbort });
      return origQuery.call(this, pid, signal, opts);
    };
    const { withStateLockAsync, inspectStateLocks } = await import(${JSON.stringify(new URL('../lib/state-lock.mjs', import.meta.url).href)});
    const expectedFt = pid => '1337000000' + String(pid).padStart(8, '0');
    try {
      // 1. warmOwnStart passes killOnAbort: false and boots the single helper.
      const d1 = path.join(root, 'd1');
      await withStateLockAsync(d1, async () => {});
      assert.equal(helperSpawns, 1);
      assert.equal(helperKills, 0);
      const firstHelperPid = helperPid;
      assert.equal(observedKillOnAbort.at(-1)?.killOnAbort, false, 'warmOwnStart must pass killOnAbort: false');

      // 2. inspectStateLocks 750ms asyncStart timeout abandons non-destructively without killing the helper.
      const d2 = path.join(root, 'd2');
      fs.mkdirSync(d2, { recursive: true });
      fs.writeFileSync(path.join(d2, 'state.lock'), JSON.stringify({
        pid: process.ppid, token: 'slow-owner', procStartFt: expectedFt(process.ppid),
      }));
      fs.writeFileSync(path.join(d2, 'state.lock.recovery'), JSON.stringify({
        pid: 2147483647, token: 'dead-guard',
      }));
      const inspected = await inspectStateLocks(d2);
      assert.equal(inspected?.status, 'warning');
      assert.equal(helperSpawns, 1, 'inspectStateLocks timeout must NOT respawn helper');
      assert.equal(helperKills, 0, 'inspectStateLocks timeout must NOT kill singleton helper');
      assert.equal(observedKillOnAbort.at(-1)?.killOnAbort, false, 'inspectStateLocks asyncStart must default killOnAbort: false');

      // Wait for the drained abandoned reply, verify exact 1:1 stdio framing on same helper PID.
      assert.deepEqual(await readProcessStart(process.pid, { platform: 'win32' }), { start: expectedFt(process.pid) });
      assert.equal(helperPid, firstHelperPid);
      assert.equal(helperKills, 0);

      // 3. policy().start inside transaction() (dead lock + live-PID guard with short 250ms budget) also preserves helper!
      const d3 = path.join(root, 'd3');
      fs.mkdirSync(d3, { recursive: true });
      fs.writeFileSync(path.join(d3, 'state.lock'), JSON.stringify({ pid: 2147483647, token: 'dead-lock' }));
      fs.writeFileSync(path.join(d3, 'state.lock.recovery'), JSON.stringify({
        pid: process.ppid, token: 'slow-guard', procStartFt: expectedFt(process.ppid),
      }));
      await assert.rejects(withStateLockAsync(d3, () => assert.fail('must time out busy'), { waitMs: 250 }), { reason: 'state_busy' });
      assert.equal(helperSpawns, 1, 'policy().start timeout must NOT respawn helper');
      assert.equal(helperKills, 0, 'policy().start timeout must NOT kill singleton helper');
      assert.equal(observedKillOnAbort.at(-1)?.killOnAbort, false, 'policy().start asyncStart must default killOnAbort: false');

      // Follow-up query still succeeds on the exact same helper PID with aligned framing.
      assert.deepEqual(await readProcessStart(process.pid, { platform: 'win32' }), { start: expectedFt(process.pid) });
      assert.equal(helperPid, firstHelperPid);
      assert.equal(helperKills, 0);
    } finally {
      stopProcessProbe();
    }
    fs.writeSync(1, 'ready\\n');
  `;
  const child = worker(t, script, [setup.root, helperFile], { watchdogMs: 15_000 });
  await child.ready;
  const result = await child.closed;
  assert.equal(result.code, 0);
});

test('R9 C7-P2-5: probeWhileHeld removes its abort listener in finally even when probe stays pending after lock release', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
  const setup = await fixture(t);
  const lock = path.join(setup.root, 'state.lock');
  const startField = process.platform === 'win32'
    ? { procStartFt: '133700000000000100' }
    : { procStartUtc: '2026-10-15T07:08:09.000Z' };
  const controller = new AbortController();
  const resolvers = [];
  t.after(() => { for (const resolve of resolvers) resolve(null); });

  for (let round = 0; round < 5; round++) {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, token: `foreign-${round}`, ...startField }));
    let release;
    try {
      const got = await withStateLockAsync(setup.root, () => `round-${round}`, {
        signal: controller.signal,
        probe: pid => {
          if (pid === process.pid) return null;
          // Unlink only after probeWhileHeld has started its probe so changed deterministically wins the race.
          release = setTimeout(() => { try { fs.unlinkSync(lock); } catch {} }, 25);
          return new Promise(resolve => { resolvers.push(resolve); });
        },
      });
      assert.equal(got, `round-${round}`);
    } finally {
      clearTimeout(release);
    }
    assert.equal(
      getEventListeners(controller.signal, 'abort').length,
      0,
      `signal must retain zero abort listeners after round ${round} while probes are still pending`,
    );
  }
  assert.equal(resolvers.length, 5, 'all 5 hanging probes ran and were detached cleanly in finally');
});

test('R10 C7-P2-1 & C7-P2-2: state-lock enforces MAX_PID = 0x7fffffff and converts openSync ELOOP/EISDIR into LOCK_INCOMPLETE without leaking paths', async t => {
  const MAX_PID = 0x7fffffff;
  const outOfRangePids = [
    MAX_PID + 1,
    0xffffffff,
    0x100000000,
    0x100000000 + process.pid,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ];

  // 1. processAlive rejects > MAX_PID without calling process.kill (preventing 32-bit int truncation/wrapping),
  //    while MAX_PID (0x7fffffff) remains valid and is checked via process.kill.
  {
    const killCalls = [];
    const origKill = process.kill;
    t.mock.method(process, 'kill', (pid, sig) => {
      killCalls.push([pid, sig]);
      return origKill.call(process, pid, sig);
    });
    for (const pid of outOfRangePids) {
      assert.equal(processAlive(pid), false, `processAlive(${pid}) must be false`);
    }
    assert.deepEqual(killCalls, [], 'out-of-range PIDs must never invoke process.kill');
    assert.equal(processAlive(MAX_PID), false);
    assert.deepEqual(killCalls, [[MAX_PID, 0]], 'MAX_PID itself must still be probed via process.kill');
    process.kill.mock.restore();
  }

  // 2. readMacProcessStart rejects > MAX_PID without spawning /bin/ps, while MAX_PID is accepted.
  for (const pid of outOfRangePids) {
    assert.equal(
      readMacProcessStart(pid, { spawnImpl: () => assert.fail(`out-of-range PID ${pid} must not spawn`) }),
      null,
    );
  }
  assert.equal(
    readMacProcessStart(MAX_PID, { spawnImpl: () => ({ status: 0, stdout: 'Thu Oct 15 07:08:09 2026\n' }) }),
    '2026-10-15T07:08:09.000Z',
  );

  // 3. macLockOwnerAlive rejects > MAX_PID without probing isAlive/readStart, while MAX_PID invokes isAlive.
  for (const pid of outOfRangePids) {
    assert.equal(
      macLockOwnerAlive(
        { pid, procStartUtc: '2026-10-15T07:08:09.000Z' },
        {
          isAlive: () => assert.fail(`out-of-range PID ${pid} must not call isAlive`),
          readStart: () => assert.fail(`out-of-range PID ${pid} must not call readStart`),
        },
      ),
      false,
    );
  }
  let probedMaxPid = false;
  assert.equal(
    macLockOwnerAlive(
      { pid: MAX_PID },
      { isAlive: pid => { probedMaxPid = pid === MAX_PID; return false; } },
    ),
    false,
  );
  assert.equal(probedMaxPid, true);

  // 4. Damaged state.lock or state.lock.recovery with pid > MAX_PID throws LOCK_INCOMPLETE (never treated as dead owner).
  for (const target of ['main', 'recovery']) {
    for (const badPid of [MAX_PID + 1, 0x100000000 + process.pid]) {
      const setup = await fixture(t);
      const lockDir = path.join(setup.root, `bad-pid-${target}-${badPid}`);
      fs.mkdirSync(lockDir, { recursive: true });
      const lockFile = path.join(lockDir, 'state.lock');
      const guardFile = path.join(lockDir, 'state.lock.recovery');
      const badBytes = JSON.stringify({ pid: badPid, token: 'damaged-owner' });
      const deadBytes = JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' });
      fs.writeFileSync(lockFile, target === 'main' ? badBytes : deadBytes);
      if (target === 'recovery') fs.writeFileSync(guardFile, badBytes);

      let syncClock = 0;
      assert.throws(
        () => withStateLock(lockDir, () => assert.fail('damaged out-of-range PID must never grant ownership'), {
          waitMs: 5000,
          now: () => (syncClock += 200),
        }),
        err => err.code === 'LOCK_INCOMPLETE' && err.reason === 'state_unavailable' && assertOfflineRecovery(err),
      );
      let asyncClock = 0;
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('damaged out-of-range PID must never grant ownership'), {
          waitMs: 5000,
          now: () => (asyncClock += 200),
        }),
        err => err.code === 'LOCK_INCOMPLETE' && err.reason === 'state_unavailable' && assertOfflineRecovery(err),
      );
      const inspected = await inspectStateLocks(lockDir);
      assert.equal(inspected?.status, 'fail');
      assert.match(inspected.detail, /offline lock recovery/);
      assert.equal(fs.readFileSync(lockFile, 'utf8'), target === 'main' ? badBytes : deadBytes);
      if (target === 'recovery') assert.equal(fs.readFileSync(guardFile, 'utf8'), badBytes);
      else assert.equal(fs.existsSync(guardFile), false);
    }
  }

  // 5. TOCTOU symlink/dir swap (ELOOP / EISDIR from openSync) on state.lock fails closed as LOCK_INCOMPLETE without leaking OS error or path.
  for (const code of ['ELOOP', 'EISDIR']) {
    const setup = await fixture(t);
    const lockDir = path.join(setup.root, `toctou-${code}`);
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    const origOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        throw Object.assign(new Error(`${code}: swapped ${lockFile}`), { code, path: lockFile });
      }
      return origOpen(file, ...args);
    });
    try {
      let clock = 0;
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must not enter on ELOOP/EISDIR'), {
          waitMs: 5000,
          now: () => (clock += 200),
        }),
        err => {
          assert.equal(err.code, 'LOCK_INCOMPLETE');
          assert.equal(err.reason, 'state_unavailable');
          assert.equal(err.message.includes(code), false);
          assert.equal(err.message.includes(lockFile), false);
          return true;
        },
      );
      const inspected = await inspectStateLocks(lockDir);
      assert.equal(inspected?.status, 'fail');
      assert.equal(inspected.detail.includes(code), false);
      assert.equal(inspected.detail.includes(lockFile), false);
    } finally {
      fs.openSync.mock.restore();
    }
  }
});

test('R13 C7-P1-1: retry() checks stop signal first, preserves 500ms incomplete grace over shorter waitMs/deadlines, and lets binding deadlines beat Windows sharing errors', async t => {
  const mkPrivateDir = (base, name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    return dir;
  };

  // 1. LOCK_INCOMPLETE on main lock or recovery guard with waitMs < 500 reports state_busy (not premature LOCK_INCOMPLETE).
  for (const kind of ['lock', 'guard']) {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, `incomplete-short-wait-${kind}`);
    const lockFile = path.join(lockDir, 'state.lock');
    const guardFile = path.join(lockDir, 'state.lock.recovery');
    fs.writeFileSync(lockFile, kind === 'lock' ? '' : JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    if (kind === 'guard') fs.writeFileSync(guardFile, '');

    let clock = 0;
    const targetFile = kind === 'lock' ? lockFile : guardFile;
    const origOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === targetFile) clock += 60;
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must not enter on incomplete lock'), {
          waitMs: 120,
          now: () => clock,
        }),
        err => err.reason === 'state_busy' && err.code !== 'LOCK_INCOMPLETE',
      );
    } finally {
      fs.openSync.mock.restore();
    }

    // With a binding call deadline < 500ms, reports CallDeadlineError (not premature LOCK_INCOMPLETE or state_busy).
    const call = startCall({ deadlineMs: 80 });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must not enter on incomplete lock'), {
          signal: call.signal,
          waitMs: 5000,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      call.dispose();
    }
  }

  // 2. retry() checks throwIfStopped(io.signal) FIRST, so an aborted signal wins over EIO and expired LOCK_INCOMPLETE.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'retry-stop-first');
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    const controller = new AbortController();
    const origOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        controller.abort();
        throw Object.assign(new Error('non-sharing io error'), { code: 'EIO' });
      }
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must abort'), { signal: controller.signal }),
        { code: 'ABORT_ERR' },
      );
    } finally {
      fs.openSync.mock.restore();
    }
  }

  // 3. Windows sharing error at io.now() >= io.until throws CallDeadlineError for a binding deadline, ABORT_ERR on abort,
  //    and still preserves the raw sharing error when only non-binding waitMs expired.
  {
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));

    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'sharing-deadline');
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    const sharingErr = Object.assign(new Error('simulated sharing violation'), { code: 'EBUSY' });

    // 3a. Binding call deadline with custom virtual clock reaching io.until -> CallDeadlineError (never raw EBUSY).
    const origOpen = fs.openSync;
    let clock = 0;
    const call = startCall({ deadlineMs: 200 });
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        clock += 250;
        throw sharingErr;
      }
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must throw deadline'), {
          signal: call.signal,
          waitMs: 5000,
          now: () => clock,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      call.dispose();
      fs.openSync.mock.restore();
    }

    // 3b. Signal aborted right as sharing error hits io.until -> ABORT_ERR (never raw EBUSY).
    clock = 0;
    const controller = new AbortController();
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        clock += 200;
        controller.abort();
        throw sharingErr;
      }
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must throw abort'), {
          signal: controller.signal,
          waitMs: 100,
          now: () => clock,
        }),
        { code: 'ABORT_ERR' },
      );
    } finally {
      fs.openSync.mock.restore();
    }

    // 3c. Non-binding waitMs without deadline -> preserves raw sharing error.
    clock = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        clock += 200;
        throw sharingErr;
      }
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must throw sharing error'), {
          waitMs: 100,
          now: () => clock,
        }),
        err => err === sharingErr,
      );
    } finally {
      fs.openSync.mock.restore();
    }
  }
});

test('R13 C7-P1-2: policy() eliminates double-clock subtraction drift and check() throws CallDeadlineError on expired binding deadlines', async t => {
  const mkPrivateDir = (base, name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    return dir;
  };

  // 1. now === mono: even if performance.now() ticks between calls during policy() setup,
  //    until equals exact signalDeadline (zero double-clock subtraction) and never downgrades to state_busy.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'mono-no-drift');
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'live-holder', createdAt: Date.now() }));

    let monoNow = 10_000;
    let inPolicy = false;
    let reads = 0;
    const origOpen = fs.openSync;
    t.mock.method(performance, 'now', () => {
      if (inPolicy) monoNow += 200; // Old `now() + remainingMs(signal)` subtracted 200ms of drift from deadline.
      return monoNow;
    });
    const call = startCall({ deadlineMs: 5000 }); // Real timer is 5s away so only virtual monoNow drives expiry.
    const targetDeadline = deadlineOf(call.signal);
    assert.ok(Number.isFinite(targetDeadline));
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) {
        inPolicy = false;
        reads++;
        // First read lands inside the old 200ms drift gap (targetDeadline - 100): old code threw state_busy here.
        // Second read crosses targetDeadline: must throw CallDeadlineError.
        monoNow = reads === 1 ? targetDeadline - 100 : targetDeadline + 1;
      }
      return origOpen(file, ...args);
    });
    try {
      inPolicy = true;
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('live holder must block'), {
          signal: call.signal,
          waitMs: 10_000,
          probe: () => null,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.equal(reads, 2, 'must survive targetDeadline - 100 without premature state_busy and stop at targetDeadline');
      assert.ok(monoNow >= targetDeadline);
    } finally {
      call.dispose();
      fs.openSync.mock.restore();
      performance.now.mock.restore();
    }
  }

  // 2. Custom now !== mono: samples now() once in policy(), tracks deadlineBinding = (rem <= waitMs),
  //    and throws CallDeadlineError (not state_busy) when custom clock hits a binding deadline.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'custom-clock-binding');
    const lockFile = path.join(lockDir, 'state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'live-holder', createdAt: Date.now() }));

    const bindingCall = startCall({ deadlineMs: 500 });
    let clock = 0;
    const origOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) clock += 300; // Virtual clock crosses binding ~500ms while real wall time is ~1ms.
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('live holder must block'), {
          signal: bindingCall.signal,
          waitMs: 5000,
          now: () => clock,
          probe: () => null,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.equal(bindingCall.signal.aborted, false, 'virtual clock reached binding deadline before real timer fired');
    } finally {
      bindingCall.dispose();
      fs.openSync.mock.restore();
    }

    // Contrast: non-binding waitMs (waitMs < rem) with custom clock still reports state_busy.
    const nonBindingCall = startCall({ deadlineMs: 5000 });
    clock = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lockFile) clock += 60;
      return origOpen(file, ...args);
    });
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('live holder must block'), {
          signal: nonBindingCall.signal,
          waitMs: 50,
          now: () => clock,
          probe: () => null,
        }),
        { reason: 'state_busy' },
      );
    } finally {
      nonBindingCall.dispose();
      fs.openSync.mock.restore();
    }
  }

  // 3. Binding deadline during live foreign probeWhileHeld and guard policy().start throws CallDeadlineError (never state_busy).
  if (['win32', 'darwin'].includes(process.platform)) {
    const setup = await fixture(t);
    const holder = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 60_000);"], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const holderClosed = new Promise(resolve => holder.once('close', resolve));
    t.after(async () => {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await holderClosed;
      stopProcessProbe();
    });
    await new Promise((resolve, reject) => {
      let out = '';
      const onError = err => { cleanup(); reject(err); };
      const onExit = (code, sig) => { cleanup(); reject(new Error(`holder exited early (${code ?? sig})`)); };
      const onData = chunk => {
        out += chunk;
        if (out.includes('ready\n')) { cleanup(); resolve(); }
      };
      const cleanup = () => {
        holder.off('error', onError);
        holder.off('exit', onExit);
        holder.stdout.off('data', onData);
      };
      holder.once('error', onError);
      holder.once('exit', onExit);
      holder.stdout.setEncoding('utf8');
      holder.stdout.on('data', onData);
    });

    let startField;
    if (process.platform === 'win32') {
      const info = await readProcessStart(holder.pid);
      assert.match(info?.start ?? '', /^\d{1,20}$/, 'must read real Windows FILETIME start for live child holder');
      startField = { procStartFt: info.start };
    } else {
      const actual = readMacProcessStart(holder.pid);
      assert.match(actual ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/, 'must read real macOS ISO start for live child holder');
      startField = { procStartUtc: actual };
    }

    const foreignDir = mkPrivateDir(setup.root, 'foreign-probe-deadline');
    fs.writeFileSync(path.join(foreignDir, 'state.lock'), JSON.stringify({
      pid: holder.pid, token: 'foreign-holder', createdAt: Date.now(), ...startField,
    }));

    const guardDir = mkPrivateDir(setup.root, 'guard-probe-deadline');
    fs.writeFileSync(path.join(guardDir, 'state.lock'), JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    fs.writeFileSync(path.join(guardDir, 'state.lock.recovery'), JSON.stringify({
      pid: holder.pid, token: 'foreign-guard', createdAt: Date.now(), ...startField,
    }));

    const runDeadlineChecks = async () => {
      // 3a. probeWhileHeld path (foreign live owner with real creation identity).
      const callA = startCall({ deadlineMs: 80 });
      try {
        await assert.rejects(
          withStateLockAsync(foreignDir, () => assert.fail('foreign lock must block'), {
            signal: callA.signal,
            waitMs: 5000,
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
      } finally {
        callA.dispose();
      }

      // 3b. policy().start path (dead lock + foreign live recovery guard with real creation identity).
      const callB = startCall({ deadlineMs: 80 });
      try {
        await assert.rejects(
          withStateLockAsync(guardDir, () => assert.fail('foreign guard must block'), {
            signal: callB.signal,
            waitMs: 5000,
          }),
          err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
      } finally {
        callB.dispose();
      }
    };

    // Warm-helper (Windows, warmed by readProcessStart above) / fast /bin/ps (macOS) pass.
    await runDeadlineChecks();

    // Windows cold-helper pass: reset helper and confirm cold startup also hits CallDeadlineError cleanly.
    if (process.platform === 'win32') {
      stopProcessProbe();
      await runDeadlineChecks();
    }
  }
});

test('R13 C7-P2-1: inspectStateLocks retryTransient lets a < 1 ms binding outer deadline abort cleanly instead of returning a transient warning', async t => {
  const setup = await fixture(t);
  const lockDir = path.join(setup.root, 'inspect-subms-deadline');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(lockDir, 0o700);
  const ownerFile = path.join(lockDir, 'state.lock');
  const altFile = path.join(setup.root, 'inspect-alt.json');
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-owner' }));
  fs.writeFileSync(altFile, JSON.stringify({ pid: process.pid, token: 'other-owner' }));

  const origLstat = fs.lstatSync;
  const fixedNow = 50_000;
  t.mock.method(performance, 'now', () => fixedNow);
  // 0.4ms remaining: old `Math.min(end - mono(), remainingMs(signal)) < 1` returned a warning instead of letting delay abort.
  const call = startCall({ deadlineMs: 0.4 });
  t.mock.method(fs, 'lstatSync', (file, opts) => {
    if (file === ownerFile && opts?.bigint) return origLstat(altFile, opts);
    return origLstat(file, opts);
  });
  try {
    await assert.rejects(
      inspectStateLocks(lockDir, { signal: call.signal }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
  } finally {
    call.dispose();
    fs.lstatSync.mock.restore();
    performance.now.mock.restore();
  }

  // Contrast: exhausting the local 300ms retry window while outer deadline is far away still returns the transient warning.
  let clockOffset = 0;
  t.mock.method(performance, 'now', () => fixedNow + clockOffset);
  const longCall = startCall({ deadlineMs: 10_000 });
  t.mock.method(fs, 'lstatSync', (file, opts) => {
    if (file === ownerFile && opts?.bigint) {
      clockOffset += 300;
      return origLstat(altFile, opts);
    }
    return origLstat(file, opts);
  });
  try {
    assert.deepEqual(
      await inspectStateLocks(lockDir, { signal: longCall.signal }),
      { status: 'warning', detail: 'The lock changed while it was inspected; retry bridge_doctor.' },
    );
  } finally {
    longCall.dispose();
    fs.lstatSync.mock.restore();
    performance.now.mock.restore();
  }
});

test('R14 C7-P2-1: asyncStart and inspectStateLocks rethrow BRIDGE_DEADLINE and ABORT_ERR while mapping local ATTEMPT_TIMEOUT to null', async t => {
  const mkPrivateDir = (base, name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    return dir;
  };
  const nativePlatform = process.platform;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!['win32', 'darwin'].includes(nativePlatform)) {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));
  }
  t.after(() => stopProcessProbe());

  const startField = process.platform === 'win32'
    ? { procStartFt: '133700000000000100' }
    : { procStartUtc: '2026-10-15T07:08:09.000Z' };

  // 1. Sub-millisecond remaining call deadline (0.4ms left, signal not yet aborted and now() < deadline):
  //    inquire() throws CallDeadlineError (BRIDGE_DEADLINE); asyncStart and inspectStateLocks must rethrow it
  //    instead of mapping to null (warning) or a lock-location failure.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'inspect-subms-async-start');
    fs.writeFileSync(path.join(lockDir, 'state.lock'), JSON.stringify({
      pid: process.pid, token: 'live-owner', ...startField,
    }));
    fs.writeFileSync(path.join(lockDir, 'state.lock.recovery'), JSON.stringify({
      pid: DEAD_PID, token: 'dead-guard',
    }));

    let monoNow = 60_000;
    t.mock.method(performance, 'now', () => monoNow);
    const call = startCall({ deadlineMs: 5000 });
    monoNow = 64_999.6; // 0.4ms left: throwIfStopped(signal) does not throw, but inquire() throws BRIDGE_DEADLINE.
    try {
      await assert.rejects(
        inspectStateLocks(lockDir, { signal: call.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.equal(call.signal.aborted, false, 'CallDeadlineError must propagate directly from inquire/asyncStart before timer abort');
    } finally {
      call.dispose();
      performance.now.mock.restore();
    }
  }

  // 2. Contrast: local until budget expires (ATTEMPT_TIMEOUT) while outer deadline is far away ->
  //    asyncStart still maps ATTEMPT_TIMEOUT to null (inconclusive warning, never CallDeadlineError).
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'inspect-local-until-timeout');
    fs.writeFileSync(path.join(lockDir, 'state.lock'), JSON.stringify({
      pid: process.pid, token: 'live-owner', ...startField,
    }));
    fs.writeFileSync(path.join(lockDir, 'state.lock.recovery'), JSON.stringify({
      pid: DEAD_PID, token: 'dead-guard',
    }));

    let monoNow = 70_000;
    let step = false;
    t.mock.method(performance, 'now', () => {
      if (step) monoNow += 800; // Crosses inspectStateLocks' local 750ms until budget while 100s call deadline stays far away.
      return monoNow;
    });
    const longCall = startCall({ deadlineMs: 100_000 });
    step = true;
    try {
      assert.deepEqual(
        await inspectStateLocks(lockDir, { signal: longCall.signal }),
        { status: 'warning', detail: 'Could not verify the lock owner. Leave the locks alone and check again after the current operation finishes.' },
      );
    } finally {
      longCall.dispose();
      performance.now.mock.restore();
    }
  }

  // 3. Direct ABORT_ERR / BRIDGE_DEADLINE thrown from probe during inspectStateLocks propagates rather than returning a generic fail.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'inspect-probe-abort-err');
    fs.writeFileSync(path.join(lockDir, 'state.lock'), JSON.stringify({
      pid: process.pid, token: 'live-owner', ...startField,
    }));
    fs.writeFileSync(path.join(lockDir, 'state.lock.recovery'), JSON.stringify({
      pid: DEAD_PID, token: 'dead-guard',
    }));

    await assert.rejects(
      inspectStateLocks(lockDir, { probe: async () => { throw cancelledError(); } }),
      { code: 'ABORT_ERR' },
    );
    await assert.rejects(
      inspectStateLocks(lockDir, { probe: async () => { throw new CallDeadlineError({ deadlineMs: 5000 }); } }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
  }

  // 4. Native win32/darwin withStateLockAsync guard probe with < 1ms remaining call deadline rethrows CallDeadlineError immediately.
  if (['win32', 'darwin'].includes(nativePlatform) && processAlive(process.ppid) && process.ppid !== process.pid) {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'lock-guard-subms-async-start');
    fs.writeFileSync(path.join(lockDir, 'state.lock'), JSON.stringify({ pid: DEAD_PID, token: 'dead-owner' }));
    fs.writeFileSync(path.join(lockDir, 'state.lock.recovery'), JSON.stringify({
      pid: process.ppid, token: 'foreign-guard', ...startField,
    }));

    let monoNow = 80_000;
    t.mock.method(performance, 'now', () => monoNow);
    const call = startCall({ deadlineMs: 5000 });
    monoNow = 84_999.6; // 0.4ms left before binding deadline; inquire throws BRIDGE_DEADLINE without starting a subprocess.
    try {
      await assert.rejects(
        withStateLockAsync(lockDir, () => assert.fail('must reject with CallDeadlineError'), {
          signal: call.signal,
          waitMs: 10_000,
        }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.equal(call.signal.aborted, false, 'withStateLockAsync must rethrow BRIDGE_DEADLINE immediately without looping to timer expiry');
    } finally {
      call.dispose();
      performance.now.mock.restore();
    }
  }
});

test('R14 C7-P2-2: inspectStateLocks checks guardPath existence after post-probe ownerPath ENOENT before returning vacant', async t => {
  const mkPrivateDir = (base, name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    return dir;
  };
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!['win32', 'darwin'].includes(process.platform)) {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    t.after(() => Object.defineProperty(process, 'platform', origPlatformDesc));
  }

  const startField = process.platform === 'win32'
    ? { procStartFt: '133700000000000100' }
    : { procStartUtc: '2026-10-15T07:08:09.000Z' };
  const mismatchToken = process.platform === 'win32'
    ? '133700000000000999'
    : '2026-10-15T08:09:10.000Z';

  // 1. Completed reaper unlinks both state.lock and state.lock.recovery while prove(guard) is in flight -> undefined (no spurious vacant).
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'reaper-completed-both');
    const lock = path.join(lockDir, 'state.lock');
    const guard = path.join(lockDir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'reaper-guard', ...startField }));

    const result = await inspectStateLocks(lockDir, {
      probe: async () => {
        fs.unlinkSync(lock);
        fs.unlinkSync(guard);
        return mismatchToken;
      },
    });
    assert.equal(result, undefined, 'completed reaper removing both lock and guard must return undefined, not vacant');
  }

  // 2. Partial reaper unlinks state.lock while leaving state.lock.recovery in place -> vacant (pass).
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'reaper-orphan-guard');
    const lock = path.join(lockDir, 'state.lock');
    const guard = path.join(lockDir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'orphan-guard', ...startField }));

    const result = await inspectStateLocks(lockDir, {
      probe: async () => {
        fs.unlinkSync(lock);
        return mismatchToken;
      },
    });
    assert.deepEqual(result, {
      status: 'pass',
      detail: 'A recovery marker remains, but no owner lock is present. The marker does not block a new acquisition while the owner lock is absent. Leave it in place.',
    });
  }

  // 3. Transient Windows sharing error on the post-ENOENT guardPath lstatSync retries and resolves cleanly when guard disappears.
  {
    const setup = await fixture(t);
    const lockDir = mkPrivateDir(setup.root, 'reaper-guard-lstat-retry');
    const lock = path.join(lockDir, 'state.lock');
    const guard = path.join(lockDir, 'state.lock.recovery');
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: 'dead-lock' }));
    fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'reaper-guard', procStartFt: '133700000000000100' }));

    const prevPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const origLstat = fs.lstatSync;
    let afterProbe = false;
    let ebusyInjected = 0;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (afterProbe && file === guard && ebusyInjected === 0) {
        ebusyInjected++;
        throw Object.assign(new Error('transient sharing'), { code: 'EBUSY' });
      }
      return origLstat(file, ...args);
    });
    try {
      const result = await inspectStateLocks(lockDir, {
        probe: async () => {
          fs.unlinkSync(lock);
          fs.unlinkSync(guard);
          afterProbe = true;
          return '133700000000000999';
        },
      });
      assert.equal(ebusyInjected, 1);
      assert.equal(result, undefined, 'transient sharing error on guardPath lstatSync must retry before observing ENOENT');
    } finally {
      fs.lstatSync.mock.restore();
      Object.defineProperty(process, 'platform', prevPlatformDesc);
    }
  }
});
