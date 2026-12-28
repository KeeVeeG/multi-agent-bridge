import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalLocalSocket } from '../lib/local-socket.mjs';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { claudeProvider } from '../lib/providers/index.mjs';
import { readProcessStart, stopProcessProbe, testing, verifyClaudeProcess } from '../lib/providers/claude/process.mjs';
import { listClaudeConversations } from '../lib/providers/claude/history.mjs';
import { callerSessionId, canonicalClaudeSocket, probeClaudeInbox, resolveClaudeCaller, resolveClaudeSession, sendToClaude, verifiedClaudeSessions } from '../lib/providers/claude/sessions.mjs';
import { pinnedPowerShellPath } from '../lib/child-env.mjs';
import { CallDeadlineError, deadlineOf, inquire, startCall } from '../lib/call-time.mjs';
import { currentTraceId, hashRef, readDiagnosticEvents, runWithDiagContext } from '../lib/diagnostics.mjs';
import { mockPipe, nativeFixture } from './native-helpers.mjs';

test('Unix endpoint byte boundaries preserve exact addresses on each supported OS', () => {
  for (const [platform, maxBytes] of [['darwin', 103], ['linux', 107]]) {
    const exact = `/tmp/${'ж'.repeat((maxBytes - 5) / 2)}`;
    assert.equal(Buffer.byteLength(exact), maxBytes);
    assert.equal(canonicalLocalSocket(exact, platform), exact);
    assert.equal(canonicalLocalSocket(exact + 'a', platform), null);
    assert.equal(canonicalLocalSocket(`/tmp/${'ж'.repeat(50)}.sock`, platform), null);
  }
});

test('Unix endpoints reject foreign pipe syntax, aliases and malformed paths', () => {
  for (const platform of ['darwin', 'linux']) {
    for (const value of ['\\\\.\\pipe\\app', '//./pipe/app', '/tmp/../x.sock', '/tmp/./x.sock',
      '/tmp//x.sock', '/tmp/', '/', 'relative.sock', '/tmp/a\n.sock', '/tmp/a\0.sock', '', null]) {
      assert.equal(canonicalLocalSocket(value, platform), null, `${platform}: ${JSON.stringify(value)}`);
    }
    assert.equal(canonicalLocalSocket('/tmp/cc-socks/123.sock', platform), '/tmp/cc-socks/123.sock');
  }
  assert.equal(canonicalLocalSocket('/tmp/a.sock', 'freebsd'), null);
});

test('Windows pipe canonicalization remains case-insensitive and rejects Unix and remote endpoints', () => {
  assert.equal(canonicalLocalSocket('\\\\.\\pipe\\LOCAL\\Case', 'win32'), '\\\\.\\pipe\\local\\case');
  assert.equal(canonicalLocalSocket('//./pipe/Case', 'win32'), '\\\\.\\pipe\\case');
  for (const value of ['/tmp/a.sock', '\\\\remote\\pipe\\app', '\\\\.\\pipe\\trailing.', '\\\\.\\pipe\\..']) {
    assert.equal(canonicalLocalSocket(value, 'win32'), null);
  }
});

const darwinRecord = { pid: 123, pidDomain: 'darwin', procStart: 'Thu Oct  8 02:03:04 2026' };
const windowsRecord = { pid: 123, pidDomain: 'win32:fixture', procStart: '133700000000000000' };
const fixtureTimeout = () => Object.assign(new Error('fixture timeout'), { transient: true });

function counted(answer) {
  const probe = async (pid, options) => { probe.calls++; return answer(probe.calls, pid, options); };
  probe.calls = 0;
  return probe;
}

test('invalid identity metadata and foreign hosts fail before any process probe (MU03)', async () => {
  const cases = [['darwin', { ...darwinRecord, pidDomain: 'linux' }], ['darwin', { ...darwinRecord, pid: '123;bad' }],
    ['darwin', { ...darwinRecord, pid: -1 }], ['darwin', { ...darwinRecord, procStart: '' }],
    ['win32', { ...windowsRecord, pidDomain: 'win32:other' }], ['win32', { ...windowsRecord, procStart: 'Thu Oct  8 02:03:04 2026' }]];
  for (const [platform, record] of cases) {
    const probe = counted(() => assert.fail('Invalid identity must fail before probing'));
    await assert.rejects(verifyClaudeProcess(record, { platform, hostName: 'fixture', probe }),
      error => error.kind === 'invalid' && /another computer or has invalid creation metadata/.test(error.message));
    assert.equal(probe.calls, 0);
  }
});

test('unsupported operating systems cannot verify a Claude process and never fall back to PID liveness', async () => {
  for (const platform of ['linux', 'freebsd']) {
    const probe = counted(() => assert.fail('Unsupported process identity must not be probed'));
    await assert.rejects(verifyClaudeProcess({ ...darwinRecord, pidDomain: platform }, { platform, probe }),
      error => error.reason === 'identity_check_unavailable' && error.kind === 'unavailable');
    assert.equal(probe.calls, 0);
  }
});

for (const [platform, record, differentStart] of [
  ['win32', windowsRecord, '133700000000000001'],
  ['darwin', darwinRecord, 'Thu Oct  8 02:03:05 2026'],
]) {
  test(`${platform} reports an inconclusive probe as unverified after three attempts, never as changed`, async () => {
    for (const answer of [() => { throw fixtureTimeout(); }, () => ({ start: 'other-start' }), () => ({ start: ' \n' }), () => ({})]) {
      const probe = counted(answer);
      await assert.rejects(verifyClaudeProcess(record, { platform, hostName: 'fixture', probe }), error => {
        assert.equal(error.kind, 'unverified');
        assert.doesNotMatch(error.message, /changed|exited|offline|reopen|restart|fixture/i);
        return true;
      });
      assert.equal(probe.calls, 3);
    }
  });

  test(`${platform} retries an inconclusive probe and stops at the first definite answer`, async () => {
    for (const start of [record.procStart, differentStart]) {
      const probe = counted(calls => { if (calls === 1) throw fixtureTimeout(); return { start }; });
      const verify = verifyClaudeProcess(record, { platform, hostName: 'fixture', probe });
      if (start === record.procStart) await verify;
      else await assert.rejects(verify, error => error.kind === 'changed');
      assert.equal(probe.calls, 2);
    }
  });

  test(`${platform} fails a verified mismatch, an exited process, per-PID access denial and an unusable check at once`, async () => {
    for (const [answer, kind] of [
      [() => ({ start: differentStart }), 'changed'],
      [() => ({ missing: true }), 'exited'],
      [() => ({ accessDenied: true }), 'access_denied'],
      [() => { throw Object.assign(new Error('fixture pid denied'), { code: 'PROCESS_ACCESS_DENIED' }); }, 'access_denied'],
      [() => { throw Object.assign(new Error('fixture refused'), { permanent: true }); }, 'unavailable'],
    ]) {
      const probe = counted(answer);
      await assert.rejects(verifyClaudeProcess(record, { platform, hostName: 'fixture', probe }), error => error.kind === kind);
      assert.equal(probe.calls, 1, kind);
    }
  });
}

test('a hung process check ends with the call deadline, not after its own attempts (FB01)', async t => {
  let now = 0, attempt;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = startCall({ deadlineMs: 300 });
  const probe = counted((_, pid, { signal }) => new Promise((resolve, reject) => {
    attempt = signal;
    signal.addEventListener('abort', () => reject(fixtureTimeout()), { once: true });
  }));
  try {
    const check = verifyClaudeProcess(windowsRecord, { platform: 'win32', hostName: 'fixture', probe, signal: call.signal });
    now = 299;
    t.mock.timers.tick(299);
    assert.equal(attempt.aborted, false);
    now = 300;
    t.mock.timers.tick(1);
    assert.equal(call.signal.reason?.code, 'BRIDGE_DEADLINE');
    assert.equal(attempt.reason, call.signal.reason);
    await assert.rejects(check, { kind: 'unverified' });
    assert.equal(probe.calls, 1);
  } finally { call.dispose(); }
});

/** A scripted PowerShell helper: `reply(pid)` returns the line it prints, or null to stay silent. */
function fakeHelper(reply) {
  const spawned = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = new EventEmitter();
    child.stdin.write = line => {
      const answer = reply(Number(line.trim()));
      if (answer !== null) queueMicrotask(() => child.stdout.emit('data', `${answer}\r\n`));
    };
    child.stdin.end = () => {};
    spawned.push({ command, args, options, child });
    queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
    return child;
  };
  return { spawned, helper: new testing.WindowsProcessHelper({ spawnImpl, idleMs: 60_000 }) };
}

test('one Windows helper process answers every identity query, without a shell per check (FB01)', async () => {
  const { spawned, helper } = fakeHelper(pid => pid === 1 ? 'S:133700000000000000' : pid === 2 ? 'E:N' : pid === 4 ? 'E:A' : 'E:F');
  try {
    assert.deepEqual(await helper.query(1), { start: '133700000000000000' });
    assert.deepEqual(await helper.query(2), { missing: true });
    assert.deepEqual(await helper.query(4), { accessDenied: true });
    await assert.rejects(helper.query(3), error => error.permanent === true);
    assert.deepEqual(await Promise.all([helper.query(1), helper.query(4), helper.query(2)]), [
      { start: '133700000000000000' },
      { accessDenied: true },
      { missing: true },
    ]);
    assert.equal(spawned.length, 1);
    const [{ command, args, options }] = spawned;
    assert.equal(command, pinnedPowerShellPath(process.env));
    assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    assert.match(args[4], /\$p=\[Diagnostics\.Process\]::GetProcessById\(\$n\);try\{\[Console\]::Out\.WriteLine\('S:'\+\$p\.get_StartTime\(\)\.ToFileTimeUtc\(\)\.ToString\(\)\)\}finally\{\$p\.Dispose\(\)\}/);
    assert.match(args[4], /catch\{\$e=\$_\.Exception;while\(\$e -is \[Management\.Automation\.MethodInvocationException\] -and \$e\.InnerException\)\{\$e=\$e\.InnerException\};/);
    assert.match(args[4], /elseif\(\$e -is \[ComponentModel\.Win32Exception\] -and \$e\.NativeErrorCode -eq 5\)\{\[Console\]::Out\.WriteLine\('E:A'\)\}/);
    assert.doesNotMatch(args[4], /catch\s*\[/, 'must not use PowerShell 5.1 typed catch clauses subject to DLR/JIT misrouting');
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
  } finally { helper.stop(); }
});

test('cancelling unsent probes in a batch or across lock handoffs shares one Windows startup', async () => {
  const writes = [];
  const { spawned, helper } = fakeHelper(pid => { writes.push(pid); return 'S:123'; });
  try {
    // The fake emits R in a microtask. Drain the queue and hand off twice before it can answer.
    const batch = Array.from({ length: 24 }, () => new AbortController());
    const cancelled = batch.map((c, i) => assert.rejects(helper.query(i + 1, c.signal), { transient: true }));
    for (const c of batch) c.abort();
    for (const pid of [25, 26]) {
      const owner = new AbortController();
      cancelled.push(assert.rejects(helper.query(pid, owner.signal), { transient: true }));
      owner.abort();
    }
    const next = helper.query(27);
    await Promise.all(cancelled);
    assert.deepEqual(await next, { start: '123' });
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].child.killed, false);
    assert.deepEqual(writes, [27]);
  } finally { helper.stop(); }
});

test('broken Windows helper pipes fail active and queued probes promptly and allow a fresh helper', async () => {
  for (const pipe of ['stdin', 'stdout']) {
    const { spawned, helper } = fakeHelper(pid => pid === 3 ? 'S:1234' : null);
    try {
      const active = helper.query(1), waiting = helper.query(2);
      await Promise.resolve(); // The first query has reached the ready helper.
      const { child } = spawned[0];
      child[pipe].emit('error', new Error('private pipe detail'));
      assert.equal(child.killed, true);
      for (const check of [active, waiting]) {
        await assert.rejects(check, error => error.transient === true && !error.message.includes('private pipe detail'));
      }
      assert.deepEqual(await helper.query(3), { start: '1234' });
      assert.equal(spawned.length, 2);
    } finally { helper.stop(); }
  }
});

test('a Windows helper that answers out of protocol or is abandoned mid-query is replaced', async () => {
  let silent = false;
  const { spawned, helper } = fakeHelper(pid => silent ? null : pid === 7 ? 'garbage' : 'S:133700000000000000');
  try {
    await assert.rejects(helper.query(7), error => error.transient === true);
    assert.equal(spawned[0].child.killed, true);
    assert.deepEqual(await helper.query(8), { start: '133700000000000000' });
    assert.equal(spawned.length, 2);
    silent = true;
    const controller = new AbortController();
    const waiting = helper.query(9, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(waiting, error => error.transient === true);
    assert.equal(spawned[1].child.killed, true, 'a late answer can never be read as the next query\'s');
    silent = false;
    assert.deepEqual(await helper.query(10), { start: '133700000000000000' });
    assert.equal(spawned.length, 3);
  } finally { helper.stop(); }
});

test('the real Windows helper reads this process, reports a missing one, and reports E:A accessDenied for protected PIDs without poisoning the helper', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  try {
    const own = await readProcessStart(process.pid, { platform: 'win32' });
    assert.match(own.start, /^[0-9]+$/);
    assert.deepEqual(await readProcessStart(2_147_483_644, { platform: 'win32' }), { missing: true });
    // PID 4 (System) throws Win32Exception(5) -> E:A ({ accessDenied: true }) for standard users,
    // or returns a valid FILETIME on elevated Administrator runners (e.g. GitHub Actions) — never E:N or E:F.
    const systemProc = await readProcessStart(4, { platform: 'win32' });
    assert.ok(
      systemProc.accessDenied === true || /^[0-9]+$/.test(systemProc.start ?? ''),
      `PID 4 must return accessDenied or a valid FILETIME, got ${JSON.stringify(systemProc)}`,
    );
    // Subsequent query on the same helper succeeds immediately.
    const ownAgain = await readProcessStart(process.pid, { platform: 'win32' });
    assert.equal(ownAgain.start, own.start);
  } finally { stopProcessProbe(); }
});

test('R2-C5#1: Windows PowerShell 5.1 helper never flips E:A to E:N after DLR/JIT compilation across >=120 alternating live and access-denied queries', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  try {
    const baseline = await readProcessStart(process.pid, { platform: 'win32' });
    assert.match(baseline.start, /^[0-9]+$/);
    // On standard users PID 4 yields E:A; on elevated CI runners PID 4 is readable, so also verify
    // PID 4 (or a protected process) keeps a stable classification across >=130 queries and never flips to E:N.
    const expectedSystem = await readProcessStart(4, { platform: 'win32' });
    assert.ok(
      expectedSystem.accessDenied === true || /^[0-9]+$/.test(expectedSystem.start ?? ''),
      `PID 4 must return accessDenied or a valid FILETIME, got ${JSON.stringify(expectedSystem)}`,
    );
    // Run 65 alternating pairs (130 live + protected queries) plus periodic missing-PID checks on one helper.
    for (let i = 0; i < 65; i++) {
      const probeSystem = await readProcessStart(4, { platform: 'win32' });
      assert.deepEqual(probeSystem, expectedSystem, `iteration ${i}: PID 4 classification must stay stable, never flip to missing (E:N)`);
      const live = await readProcessStart(process.pid, { platform: 'win32' });
      assert.deepEqual(live, { start: baseline.start }, `iteration ${i}: live PID must keep exact FILETIME`);
      if (i % 15 === 0) {
        assert.deepEqual(await readProcessStart(2_147_483_644, { platform: 'win32' }), { missing: true }, `iteration ${i}: missing PID must return missing`);
      }
    }
  } finally { stopProcessProbe(); }
});

test('R2-C5#4: claudeProvider.validateHistoryId tags invalid UUIDs with reason=invalid_argument', () => {
  const valid = randomUUID();
  assert.equal(claudeProvider.validateHistoryId(valid), valid);
  for (const invalid of ['', 'not-a-uuid', '12345', null, undefined, 42, `${valid} `]) {
    assert.throws(
      () => claudeProvider.validateHistoryId(invalid),
      err => err instanceof Error && err.reason === 'invalid_argument' && /exact Claude Code session UUID/i.test(err.message),
      `must reject ${JSON.stringify(invalid)} with invalid_argument`,
    );
  }
});

test('C5-P1#1: per-PID access denial (E:A) maps to access_denied, never host-wide identity_check_unavailable, and never masks healthy sibling windows', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => { try { child.kill(); } catch {} });
  assert.ok(Number.isInteger(child.pid) && child.pid > 0 && child.pid !== process.pid);

  const deniedPid = child.pid;
  const healthyPid = process.pid;
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';

  const deniedPipe = await mockPipe(t);
  const healthyPipe = await mockPipe(t);
  const staleSessionId = randomUUID();
  const healthySessionId = randomUUID();

  const writeReg = (pid, sessionId, socketPath, statusUpdatedAt, name) => {
    fs.writeFileSync(path.join(registryDir, `${pid}.json`), JSON.stringify({
      pid,
      sessionId,
      entrypoint: 'cli',
      procStart,
      pidDomain,
      messagingSocketPath: socketPath,
      cwd: fixture.cwd,
      name,
      status: 'idle',
      statusUpdatedAt,
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${pid}.${keyHash}.key`), JSON.stringify({
      peerToken: '5'.repeat(32),
      [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
      pidDomain,
    }));
  };

  // 1. Distinct sessions: stale elevated/SYSTEM PID (newer statusUpdatedAt) + healthy sibling window.
  writeReg(deniedPid, staleSessionId, deniedPipe.pipePath, 9000, 'Stale Elevated Window');
  writeReg(healthyPid, healthySessionId, healthyPipe.pipePath, 1000, 'Healthy Sibling Window');

  const probe = async pid => pid === deniedPid ? { accessDenied: true } : { start: procStart };

  const listed = await verifiedClaudeSessions({ registryDir, probe });
  assert.deepEqual(listed.sessions.map(s => s.sessionId), [healthySessionId]);
  assert.equal(listed.issues.some(i => i.reason === 'identity_check_unavailable'), false);
  assert.equal(listed.issues.some(i => i.reason === 'access_denied'), true);

  const catalog = await listClaudeConversations({
    registryDir, probe, projectsDir: path.join(fixture.root, 'projects'), ownerThreadId: 'owner-a',
    exchange: { contacts: new Map(), orders: new Map() },
  });
  assert.deepEqual(catalog.conversations.map(c => c.session_id), [healthySessionId]);
  assert.deepEqual(catalog.warnings, ['Some Claude inboxes could not be verified.']);

  // Doctor mode (firstOnly: true) still discovers the healthy sibling even though the denied PID is scanned first.
  const doctorScan = await verifiedClaudeSessions({ registryDir, probe, firstOnly: true });
  assert.deepEqual(doctorScan.sessions.map(s => s.sessionId), [healthySessionId]);
  assert.equal(doctorScan.issues.some(i => i.reason === 'identity_check_unavailable'), false);

  // Direct resolve/caller on the denied PID alone reports access_denied (never identity_check_unavailable).
  await assert.rejects(
    resolveClaudeSession(staleSessionId, { registryDir, probe }),
    error => error.reason === 'access_denied' && error.kind === 'access_denied',
  );
  await assert.rejects(
    resolveClaudeCaller({ registryDir, parentPid: deniedPid, probe }),
    error => error.reason === 'access_denied' && error.kind === 'access_denied',
  );

  // 2. Same sessionId open in two windows: stale recycled denied PID (higher statusUpdatedAt) + healthy sibling window.
  writeReg(deniedPid, healthySessionId, deniedPipe.pipePath, 9999, 'Stale Recycled Same-Session');
  const resolved = await resolveClaudeSession(healthySessionId, { registryDir, probe });
  assert.equal(resolved.pid, healthyPid);
  assert.equal(resolved.sessionId, healthySessionId);
});

test('a Windows helper that never becomes ready fails its queue on the startup deadline and permits retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let spawns = 0;
  const helper = new testing.WindowsProcessHelper({ startupMs: 100, spawnImpl() {
    const child = Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new EventEmitter(), kill() {} });
    child.stdin.write = () => queueMicrotask(() => child.stdout.emit('data', 'S:123\n'));
    child.stdin.end = () => {}; child.stdout.setEncoding = () => {};
    if (++spawns > 1) queueMicrotask(() => child.stdout.emit('data', 'R\n'));
    return child;
  } });
  try {
    const retry = inquire(({ signal }) => helper.query(1, signal));
    t.mock.timers.tick(99);
    const waiting = assert.rejects(helper.query(2), { transient: true });
    t.mock.timers.tick(1);
    await waiting;
    assert.deepEqual(await retry, { start: '123' });
    assert.equal(spawns, 2);
  } finally { helper.stop(); }
});

test('Wave 1C: Claude history metadata cache skips re-opening unchanged files, isolates owners, tracks sidecar changes, and preserves symlink/deletion invariants', async t => {
  const fixture = await nativeFixture(t);
  const sessionId = randomUUID();
  const projectsDir = path.join(fixture.root, 'projects');
  const projectDir = path.join(projectsDir, 'proj-cache');
  fs.mkdirSync(projectDir, { recursive: true });
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(jsonlPath, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'JSONL Title V1', cwd: fixture.cwd })}\n`);
  const sidecarDir = path.join(projectDir, sessionId);
  fs.mkdirSync(sidecarDir, { recursive: true });
  const sidecarFile = path.join(sidecarDir, 'custom-title.json');
  fs.writeFileSync(sidecarFile, JSON.stringify({ customTitle: 'Sidecar Title V1' }));

  const baseArgs = {
    projectsDir,
    registryDir: path.join(fixture.root, 'absent-reg'),
    stateDir: fixture.stateDir,
    ownerThreadId: 'owner-a',
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  };

  let openCalls = 0;
  const origOpen = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (target, ...rest) => {
    if (String(target) === jsonlPath || String(target) === sidecarFile) openCalls++;
    return origOpen.call(fsPromises, target, ...rest);
  });

  // 1. Cold poll reads both .jsonl and custom-title.json.
  const first = await listClaudeConversations(baseArgs);
  assert.equal(first.conversations.length, 1);
  assert.equal(first.conversations[0].title, 'Sidecar Title V1');
  assert.equal(openCalls, 2);

  // 2. Warm poll with unchanged files opens 0 files and applies owner-specific last_contact_at.
  openCalls = 0;
  const warmOwnerA = await listClaudeConversations({
    ...baseArgs,
    exchange: { contacts: new Map([[sessionId, 5555]]), orders: new Map([[sessionId, 5555]]), warnings: [] },
  });
  assert.equal(openCalls, 0, 'unchanged .jsonl and sidecar must be served from cache without fs.open');
  assert.equal(warmOwnerA.conversations[0].title, 'Sidecar Title V1');
  assert.equal(warmOwnerA.conversations[0].last_contact_at, 5555);

  // 3. Different owner with no bridge contact must NOT inherit owner-a's mutated last_contact_at.
  const warmOwnerB = await listClaudeConversations({
    ...baseArgs,
    ownerThreadId: 'owner-b',
  });
  assert.equal(openCalls, 0);
  assert.equal(warmOwnerB.conversations[0].last_contact_at, null);

  // 4. Modifying sidecar invalidates cache and picks up the new title.
  await new Promise(resolve => setTimeout(resolve, 25));
  fs.writeFileSync(sidecarFile, JSON.stringify({ customTitle: 'Sidecar Title V2 Extended' }));
  const afterSidecarEdit = await listClaudeConversations(baseArgs);
  assert.ok(openCalls >= 2, 'sidecar change must invalidate cached metadata');
  assert.equal(afterSidecarEdit.conversations[0].title, 'Sidecar Title V2 Extended');

  // 5. Deleting sidecar and appending to .jsonl invalidates cache and reflects the new .jsonl title.
  openCalls = 0;
  fs.rmSync(sidecarFile);
  await new Promise(resolve => setTimeout(resolve, 25));
  fs.appendFileSync(jsonlPath, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'JSONL Title V2' })}\n`);
  const afterJsonlEdit = await listClaudeConversations(baseArgs);
  assert.equal(openCalls, 1);
  assert.equal(afterJsonlEdit.conversations[0].title, 'JSONL Title V2');

  // 6. Corrupted sidecar is never silently cached: warning must appear on repeated polls.
  fs.writeFileSync(sidecarFile, '{corrupted');
  const corrupt1 = await listClaudeConversations(baseArgs);
  assert.ok(corrupt1.warnings.some(w => /custom title metadata/.test(w)));
  const corrupt2 = await listClaudeConversations(baseArgs);
  assert.ok(corrupt2.warnings.some(w => /custom title metadata/.test(w)));

  // 7. Deleting the .jsonl file or replacing the project dir with a junction NEVER serves cached metadata.
  fs.rmSync(sidecarFile);
  await listClaudeConversations(baseArgs); // repopulate clean cache
  fs.rmSync(jsonlPath);
  const afterDelete = await listClaudeConversations(baseArgs);
  assert.deepEqual(afterDelete.conversations, []);

  // Re-seed, warm cache, then swap project dir with a junction to an outside dir.
  const outsideDir = path.join(fixture.root, 'outside-proj');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(jsonlPath, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Cached Before Symlink' })}\n`);
  fs.writeFileSync(path.join(outsideDir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Outside Secret' })}\n`);
  assert.equal((await listClaudeConversations(baseArgs)).conversations[0].title, 'Cached Before Symlink');
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, projectDir, process.platform === 'win32' ? 'junction' : 'dir');
  const afterSymlink = await listClaudeConversations(baseArgs);
  assert.deepEqual(afterSymlink.conversations, []);
});

test('Wave 1C: verifiedClaudeSessions probes most-recently-active session groups first so hung old windows cannot starve active ones', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });

  // Spawn a real sleeping child process so both registrations pass processAlive(pid).
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => { try { child.kill(); } catch {} });
  assert.ok(Number.isInteger(child.pid) && child.pid > 0 && child.pid !== process.pid);

  const lowPid = Math.min(process.pid, child.pid);
  const highPid = Math.max(process.pid, child.pid);
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';

  const oldPipe = await mockPipe(t);
  const activePipe = await mockPipe(t);
  const oldSessionId = randomUUID();
  const activeSessionId = randomUUID();

  const writeSession = (pid, sessionId, socketPath, statusUpdatedAt, name) => {
    fs.writeFileSync(path.join(registryDir, `${pid}.json`), JSON.stringify({
      pid,
      sessionId,
      entrypoint: 'cli',
      procStart,
      pidDomain,
      messagingSocketPath: socketPath,
      cwd: fixture.cwd,
      name,
      status: 'idle',
      statusUpdatedAt,
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${pid}.${keyHash}.key`), JSON.stringify({
      peerToken: '4'.repeat(32),
      [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
      pidDomain,
    }));
  };

  // Lower PID is OLD and hung; higher PID is NEWER and active.
  writeSession(lowPid, oldSessionId, oldPipe.pipePath, 1000, 'Hung Old Window');
  writeSession(highPid, activeSessionId, activePipe.pipePath, 9000, 'Active Recent Window');

  const probedPids = [];
  const probe = (pid, { signal } = {}) => {
    probedPids.push(pid);
    if (pid === highPid) return Promise.resolve({ start: procStart });
    return new Promise((_resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('hung probe'), { transient: true }));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  // 1. Full scan with tight budget: active higher-PID session is verified FIRST and returned even though old lower-PID hangs!
  const result = await verifiedClaudeSessions({ registryDir, probe, budgetMs: 350 });
  assert.equal(probedPids[0], highPid, 'most recently active group must be probed first');
  assert.deepEqual(result.sessions.map(s => s.sessionId), [activeSessionId]);

  // 2. firstOnly (bridge_doctor mode) succeeds immediately on the active session without touching the hung old window!
  probedPids.length = 0;
  const firstOnlyRes = await verifiedClaudeSessions({ registryDir, probe, firstOnly: true, budgetMs: 2000 });
  assert.deepEqual(probedPids, [highPid]);
  assert.deepEqual(firstOnlyRes.sessions.map(s => s.sessionId), [activeSessionId]);
});

test('Wave 2B: Claude inbox_write and process_probe spans record failures/retries without leaking tokens, paths, or message text', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });

  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const secretToken = 'abcdef0123456789abcdef0123456789';
  const secretMsg = 'CLAUDE_SECRET_MESSAGE_DO_NOT_LOG_12345';
  const sessionId = randomUUID();
  const pipe = await mockPipe(t);
  await pipe.close();

  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd: fixture.cwd,
    name: 'Diag Claude Session',
  }));
  const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: secretToken,
    [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
    pidDomain,
  }));

  // 1. sendToClaude socket error -> inbox_write span with transport: 'native', target_ref, wrote: false, detail: 'claude_socket_error'
  let writeTrace;
  await assert.rejects(
    runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'send', app: 'claude' }, () => {
      writeTrace = currentTraceId();
      return sendToClaude({ socketPath: pipe.pipePath, token: secretToken, message: secretMsg, sessionId });
    }),
    err => err.reason === 'target_unavailable',
  );
  const writeEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: writeTrace, limit: 50 });
  const writeSpan = writeEvents.find(e => e.comp === 'claude' && e.phase === 'inbox_write');
  assert.ok(writeSpan, `expected claude inbox_write span; got ${JSON.stringify(writeEvents)}`);
  assert.equal(writeSpan.transport, 'native');
  assert.equal(writeSpan.target_ref, hashRef('target', sessionId));
  assert.equal(writeSpan.wrote, false);
  assert.equal(writeSpan.detail, 'claude_socket_error');
  assert.equal(typeof writeSpan.err_code, 'string');

  // 2. resolveClaudeCaller process_probe retry + success emits warn process_probe span!
  let probeCalls = 0;
  let retryTrace;
  await runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_deliveries', app: 'claude' }, async () => {
    retryTrace = currentTraceId();
    const caller = await resolveClaudeCaller({
      registryDir,
      parentPid: process.pid,
      socketPath: pipe.pipePath,
      probe: async () => {
        probeCalls++;
        if (probeCalls === 1) throw Object.assign(new Error('transient timeout'), { transient: true });
        return { start: procStart };
      },
    });
    assert.equal(caller.sessionId, sessionId);
  });
  const retryEvents = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: retryTrace, limit: 50 });
  const probeSpan = retryEvents.find(e => e.comp === 'claude' && e.phase === 'process_probe');
  assert.ok(probeSpan, `expected claude process_probe span on retry; got ${JSON.stringify(retryEvents)}`);
  assert.equal(probeSpan.attempt, 2);
  assert.equal(probeSpan.detail, 'process_probe_retried');
  assert.equal(probeSpan.lvl, 'warn');

  // 3. Zero secrets/paths/tokens leaked into diagnostics!
  const diagDir = path.join(fixture.stateDir, 'diagnostics');
  const rawDiag = fs.readdirSync(diagDir).map(n => fs.readFileSync(path.join(diagDir, n), 'utf8')).join('\n');
  for (const forbidden of [secretToken, secretMsg, pipe.pipePath, sessionId]) {
    assert.equal(rawDiag.includes(forbidden), false, `Claude diagnostics must never leak ${forbidden}`);
  }
});

test('R3-C5#1: resolveClaudeCaller reports reason=access_denied and emits access_denied diagnostics on EACCES/EPERM reading <parentPid>.json', async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });
  const recordPath = path.join(registryDir, `${process.pid}.json`);
  fs.writeFileSync(recordPath, JSON.stringify({ pid: process.pid, sessionId: randomUUID() }));

  const origOpenSync = fs.openSync;
  for (const code of ['EACCES', 'EPERM']) {
    let trace;
    const mock = t.mock.method(fs, 'openSync', (target, ...rest) => {
      if (target === recordPath) {
        throw Object.assign(new Error(`simulated ${code} on caller registration`), { code });
      }
      return origOpenSync.call(fs, target, ...rest);
    });
    try {
      await assert.rejects(
        runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_deliveries', app: 'claude' }, () => {
          trace = currentTraceId();
          return resolveClaudeCaller({
            registryDir,
            parentPid: process.pid,
            probe: () => assert.fail('must not probe process when caller registration access is denied'),
          });
        }),
        error => error.reason === 'access_denied' && /Access to the caller registration was denied/.test(error.message),
        `${code} reading <parentPid>.json must report reason=access_denied, not caller_invalid`,
      );
    } finally {
      mock.mock.restore();
    }
    const events = readDiagnosticEvents({ stateDir: fixture.stateDir, trace, limit: 50 });
    const failEvent = events.find(e => e.comp === 'claude' && e.phase === 'process_probe' && e.ok === false);
    assert.ok(failEvent, `expected process_probe failure event for ${code}; got ${JSON.stringify(events)}`);
    assert.equal(failEvent.reason, 'access_denied');
    assert.equal(failEvent.detail, 'caller_denied');
  }

  // Non-denied registration errors (missing or unreadable) must continue reporting caller_invalid.
  let unreadableTrace;
  const ioMock = t.mock.method(fs, 'openSync', (target, ...rest) => {
    if (target === recordPath) throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
    return origOpenSync.call(fs, target, ...rest);
  });
  try {
    await assert.rejects(
      runWithDiagContext({ stateDir: fixture.stateDir, env: {}, comp: 'service', op: 'list_deliveries', app: 'claude' }, () => {
        unreadableTrace = currentTraceId();
        return resolveClaudeCaller({ registryDir, parentPid: process.pid, probe: () => assert.fail('must not probe') });
      }),
      error => error.reason === 'caller_invalid',
    );
  } finally {
    ioMock.mock.restore();
  }
  const unreadableEvent = readDiagnosticEvents({ stateDir: fixture.stateDir, trace: unreadableTrace, limit: 50 })
    .find(e => e.comp === 'claude' && e.phase === 'process_probe' && e.ok === false);
  assert.equal(unreadableEvent?.reason, 'caller_invalid');
  assert.equal(unreadableEvent?.detail, 'caller_unreadable');
});

test('R5-P2-1: claudeProvider.doctor strips imperative repair verbs on target_busy/target_unverified while preserving observational inconclusive notes', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const REPAIR_VERBS = /\b(?:retry|check|run|restart|reload|reopen|select|update|ask|open|start|upgrade|unset|disable|set)\b/i;
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r5-p2-1-${randomUUID().replaceAll('-', '')}`
    : `/tmp/r5-p2-1-${randomUUID().slice(0, 12)}.sock`;
  const sessionId = randomUUID();
  const recordPath = path.join(registryDir, `${process.pid}.json`);
  const writeReg = () => {
    fs.writeFileSync(recordPath, JSON.stringify({
      pid: process.pid,
      sessionId,
      entrypoint: 'cli',
      procStart,
      pidDomain,
      messagingSocketPath: pipePath,
      cwd: fixture.cwd,
      name: 'Doctor Fact Session',
      status: 'idle',
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipePath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
      peerToken: '7'.repeat(32),
      [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
      pidDomain,
    }));
  };
  writeReg();

  const healthyProbe = async () => ({ start: procStart });

  // 1. target_busy (EBUSY from connect): strips "Retry the same call." from claude_inbox.detail.
  {
    const mock = t.mock.method(net, 'connect', () => {
      const sock = Object.assign(new EventEmitter(), { destroy() {} });
      queueMicrotask(() => sock.emit('error', Object.assign(new Error('busy'), { code: 'EBUSY' })));
      return sock;
    });
    syncBuiltinESMExports();
    try {
      const res = await claudeProvider.doctor({ processProbe: healthyProbe }, { registryDir }, {});
      const check = res.checks.find(c => c.name === 'claude_inbox');
      assert.equal(check.status, 'warning');
      assert.equal(check.reason, 'target_unverified');
      assert.equal(check.detail, 'The registered Claude inbox is busy.');
      assert.doesNotMatch(check.detail, REPAIR_VERBS);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // 2. target_unverified from transient process probe failure: strips "Retry the same call." from claude_inbox.detail.
  {
    const res = await claudeProvider.doctor(
      { processProbe: async () => { throw Object.assign(new Error('probe timeout'), { transient: true }); } },
      { registryDir },
      {},
    );
    const check = res.checks.find(c => c.name === 'claude_inbox');
    assert.equal(check.status, 'warning');
    assert.equal(check.reason, 'target_unverified');
    assert.equal(check.detail, 'Could not verify the registered Claude Code conversation in time.');
    assert.doesNotMatch(check.detail, REPAIR_VERBS);
  }

  // 3. target_unverified from unreadable registration on reread: strips "Check access and retry." from claude_inbox.detail.
  {
    const origOpen = fs.openSync;
    let recordOpens = 0;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordPath && ++recordOpens >= 2) {
        throw Object.assign(new Error('reread io error'), { code: 'EIO' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const res = await claudeProvider.doctor({ processProbe: healthyProbe }, { registryDir }, {});
      const check = res.checks.find(c => c.name === 'claude_inbox');
      assert.equal(check.status, 'warning');
      assert.equal(check.reason, 'target_unverified');
      assert.equal(check.detail, 'Could not verify the Claude registration on reread.');
      assert.doesNotMatch(check.detail, REPAIR_VERBS);
    } finally {
      mock.mock.restore();
    }
  }

  // 4. Observational inconclusive trailing sentence ("Its availability is inconclusive.") is preserved!
  {
    const mock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    syncBuiltinESMExports();
    try {
      const res = await claudeProvider.doctor({ processProbe: healthyProbe }, { registryDir }, { budgetMs: 3000 });
      const check = res.checks.find(c => c.name === 'claude_inbox');
      assert.equal(check.status, 'warning');
      assert.equal(check.reason, 'target_unverified');
      assert.equal(check.detail, 'A Claude inbox did not accept a local connection in time. Its availability is inconclusive.');
      assert.doesNotMatch(check.detail, REPAIR_VERBS);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('R5-P2-3: callerSessionId survives transient sharing/rename races within its short budget and returns null immediately on missing or stale corrupt files', async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r5-p2-3-${randomUUID().replaceAll('-', '')}`
    : `/tmp/r5-p2-3-${randomUUID().slice(0, 12)}.sock`;
  const sessionId = randomUUID();
  const recordPath = path.join(registryDir, `${process.pid}.json`);
  const validJson = JSON.stringify({
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipePath,
    cwd: fixture.cwd,
    name: 'Caller Session',
  });
  fs.writeFileSync(recordPath, validJson);

  // 1. Transient sharing error (EPERM on win32 / EBUSY on POSIX) succeeds within short budget.
  const transientCode = process.platform === 'win32' ? 'EPERM' : 'EBUSY';
  {
    const origOpen = fs.openSync;
    let attempts = 0;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordPath && ++attempts <= 2) {
        throw Object.assign(new Error('transient lock'), { code: transientCode });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const started = performance.now();
      const got = callerSessionId({ registryDir, parentPid: process.pid });
      const elapsed = performance.now() - started;
      assert.equal(got, sessionId);
      assert.equal(attempts, 3);
      assert.ok(elapsed < 500, `expected short bounded retry, took ${elapsed}ms`);
    } finally {
      mock.mock.restore();
    }
  }

  // 2. Transient atomic rename race (ENOENT on openSync after lstatSync observed the file) succeeds!
  {
    const origOpen = fs.openSync;
    let attempts = 0;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordPath && ++attempts === 1) {
        throw Object.assign(new Error('transient rename gap'), { code: 'ENOENT' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const got = callerSessionId({ registryDir, parentPid: process.pid });
      assert.equal(got, sessionId);
      assert.equal(attempts, 2);
    } finally {
      mock.mock.restore();
    }
  }

  // 3. Missing file (ENOENT on initial lstatSync) returns null immediately with zero retries / zero Atomics.wait!
  {
    const waits = t.mock.method(Atomics, 'wait', () => assert.fail('missing file must not wait'));
    let openCalls = 0;
    const origOpen = fs.openSync;
    const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      openCalls++;
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const got = callerSessionId({ registryDir, parentPid: 2_147_483_644 });
      assert.equal(got, null);
      assert.equal(openCalls, 0);
      assert.equal(waits.mock.callCount(), 0);
    } finally {
      openMock.mock.restore();
      waits.mock.restore();
    }
  }

  // 4. Stale corrupt JSON file (mtime > 2s old) returns null immediately with zero retries / zero Atomics.wait!
  {
    fs.writeFileSync(recordPath, '{"pid":');
    const staleDate = new Date(Date.now() - 10_000);
    fs.utimesSync(recordPath, staleDate, staleDate);
    const waits = t.mock.method(Atomics, 'wait', () => assert.fail('stale corrupt file must not wait'));
    let opens = 0;
    const origOpen = fs.openSync;
    const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordPath) opens++;
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const got = callerSessionId({ registryDir, parentPid: process.pid });
      assert.equal(got, null);
      assert.equal(opens, 1);
      assert.equal(waits.mock.callCount(), 0);
    } finally {
      openMock.mock.restore();
      waits.mock.restore();
      fs.writeFileSync(recordPath, validJson);
    }
  }
});

test('R5-P2-5: verifiedClaudeSessions, resolveClaudeSession, and resolveClaudeCaller throw immediately on stopped signals without disk I/O', async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });

  const abortedAc = new AbortController();
  abortedAc.abort();
  const expiredCall = startCall({ deadlineMs: 0, startedAt: performance.now() - 10 });
  t.after(() => expiredCall.dispose());

  let diskOps = 0;
  const origLstat = fs.lstatSync;
  const origReaddir = fs.readdirSync;
  const origOpen = fs.openSync;
  t.mock.method(fs, 'lstatSync', (...args) => { diskOps++; return origLstat.apply(fs, args); });
  t.mock.method(fs, 'readdirSync', (...args) => { diskOps++; return origReaddir.apply(fs, args); });
  t.mock.method(fs, 'openSync', (...args) => { diskOps++; return origOpen.apply(fs, args); });
  const neverProbe = () => assert.fail('probe must not be invoked on stopped signal');

  for (const [label, signal, checkErr] of [
    ['aborted', abortedAc.signal, err => err.name === 'AbortError' && err.code === 'ABORT_ERR'],
    ['expired', expiredCall.signal, err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline'],
  ]) {
    await assert.rejects(
      verifiedClaudeSessions({ registryDir, signal, probe: neverProbe }),
      checkErr,
      `verifiedClaudeSessions (${label})`,
    );
    await assert.rejects(
      resolveClaudeSession(randomUUID(), { registryDir, signal, probe: neverProbe }),
      checkErr,
      `resolveClaudeSession (${label})`,
    );
    await assert.rejects(
      resolveClaudeCaller({ registryDir, parentPid: process.pid, signal, probe: neverProbe }),
      checkErr,
      `resolveClaudeCaller (${label})`,
    );
  }
  assert.equal(diskOps, 0, 'entry throwIfStopped must avoid all synchronous disk I/O');
});

test('R7#6: listClaudeConversations rewinds next_cursor when a project directory changes mid-scan in scanNative or final verification', async t => {
  const fixture = await nativeFixture(t);
  const projectsDir = path.join(fixture.root, 'projects');
  const projectDir = path.join(projectsDir, 'proj-rewind');
  const registryDir = path.join(fixture.root, 'empty-reg');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  const id1 = '00000000-0000-4000-8000-000000000001';
  const id2 = '00000000-0000-4000-8000-000000000002';
  const id3 = '00000000-0000-4000-8000-000000000003';
  const file1 = path.join(projectDir, `${id1}.jsonl`);
  const file2 = path.join(projectDir, `${id2}.jsonl`);
  const file3 = path.join(projectDir, `${id3}.jsonl`);
  for (const [id, file, label] of [[id1, file1, 'One'], [id2, file2, 'Two'], [id3, file3, 'Three']]) {
    fs.writeFileSync(file, `${JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: label, cwd: fixture.cwd })}\n`);
  }

  const baseArgs = {
    projectsDir,
    registryDir,
    stateDir: fixture.stateDir,
    ownerThreadId: 'owner-rewind',
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  };
  const decodeCursor = token => JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  const expectedProjectKey = createHash('sha256').update('proj-rewind').digest('hex');

  // 1. Mid-scan project directory change during scanNative's post-loop verifyDirectory rewinds next_cursor to file: ''
  //    so the discarded first file is NOT skipped on the next page.
  {
    let now = performance.now();
    let file1Opened = false;
    let failPostLoopLstat = false;
    const nowMock = t.mock.method(performance, 'now', () => {
      if (file1Opened) failPostLoopLstat = true; // Next performance.now() after file1 opens is scanNative's stopAt check before file2.
      return now;
    });
    const origOpen = fsPromises.open;
    const origLstat = fsPromises.lstat;
    const openMock = t.mock.method(fsPromises, 'open', async (target, ...rest) => {
      const handle = await origOpen.call(fsPromises, target, ...rest);
      if (String(target) === file1) {
        now += 30_000; // Exceed scanNative's stopAt after reading file1 so next stops at file2.
        file1Opened = true;
      }
      return handle;
    });
    const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
      if (failPostLoopLstat && String(target) === projectDir) {
        throw Object.assign(new Error('project dir moved mid-scan'), { code: 'ENOENT' });
      }
      return origLstat.call(fsPromises, target, ...rest);
    });
    try {
      const page1 = await listClaudeConversations(baseArgs);
      assert.deepEqual(page1.conversations, [], 'changed project values must be discarded');
      assert.ok(page1.warnings.some(w => /project metadata directories changed/.test(w)));
      assert.ok(page1.next_cursor, 'must emit rewound next_cursor');
      assert.deepEqual(
        { project: decodeCursor(page1.next_cursor).project, file: decodeCursor(page1.next_cursor).file },
        { project: expectedProjectKey, file: '' },
      );

      // Resuming from the rewound cursor returns all 3 files without skipping id1.
      openMock.mock.restore();
      lstatMock.mock.restore();
      nowMock.mock.restore();
      const resumed = await listClaudeConversations({ ...baseArgs, cursor: page1.next_cursor });
      assert.deepEqual(resumed.conversations.map(c => c.session_id).sort(), [id1, id2, id3]);
      assert.equal(resumed.next_cursor, null);
    } finally {
      openMock.mock.restore();
      lstatMock.mock.restore();
      nowMock.mock.restore();
    }
  }

  // 2. Project directory change in listClaudeConversations' final verifyDirectory while resuming mid-project (before.file = id2.jsonl)
  //    rewinds next_cursor back to before.file (id2.jsonl), neither skipping id2 nor duplicating id1.
  {
    const projectsDir2 = path.join(fixture.root, 'projects-2');
    const projectDir2 = path.join(projectsDir2, 'proj-rewind-2');
    fs.mkdirSync(projectDir2, { recursive: true });
    const f1 = path.join(projectDir2, `${id1}.jsonl`);
    const f2 = path.join(projectDir2, `${id2}.jsonl`);
    const f3 = path.join(projectDir2, `${id3}.jsonl`);
    for (const [id, file, label] of [[id1, f1, 'One'], [id2, f2, 'Two'], [id3, f3, 'Three']]) {
      fs.writeFileSync(file, `${JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: label, cwd: fixture.cwd })}\n`);
    }
    const baseArgs2 = { ...baseArgs, projectsDir: projectsDir2 };
    const expectedKey2 = createHash('sha256').update('proj-rewind-2').digest('hex');

    let now = performance.now();
    const nowMock = t.mock.method(performance, 'now', () => now);
    const origOpen = fsPromises.open;
    const origLstat = fsPromises.lstat;
    const origReaddirSync = fs.readdirSync;

    // First obtain a clean cursor pointing at f2 (after reading f1).
    let stopAfter = f1;
    const openMock = t.mock.method(fsPromises, 'open', async (target, ...rest) => {
      const handle = await origOpen.call(fsPromises, target, ...rest);
      if (String(target) === stopAfter) now += 30_000;
      return handle;
    });
    let page1;
    try {
      page1 = await listClaudeConversations(baseArgs2);
      assert.deepEqual(page1.conversations.map(c => c.session_id), [id1]);
      assert.ok(page1.next_cursor);
      assert.equal(decodeCursor(page1.next_cursor).file, `${id2}.jsonl`);

      // On page 2, scanNative reads id2 cleanly and stops before id3; then after scanNative finishes
      // (signaled when verifiedClaudeSessions reads registryDir), projectDir2 changes before final verifyDirectory.
      stopAfter = f2;
      let failFinalVerify = false;
      const readdirMock = t.mock.method(fs, 'readdirSync', (target, ...rest) => {
        if (String(target) === registryDir) failFinalVerify = true;
        return origReaddirSync.call(fs, target, ...rest);
      });
      const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
        if (failFinalVerify && String(target) === projectDir2) {
          throw Object.assign(new Error('project dir changed before final verify'), { code: 'ENOENT' });
        }
        return origLstat.call(fsPromises, target, ...rest);
      });
      try {
        const page2 = await listClaudeConversations({ ...baseArgs2, cursor: page1.next_cursor });
        assert.deepEqual(page2.conversations, [], 'changed project values must be discarded on final verify');
        assert.ok(page2.warnings.some(w => /project metadata directories changed/.test(w)));
        assert.ok(page2.next_cursor);
        assert.deepEqual(
          { project: decodeCursor(page2.next_cursor).project, file: decodeCursor(page2.next_cursor).file },
          { project: expectedKey2, file: `${id2}.jsonl` },
        );

        lstatMock.mock.restore();
        readdirMock.mock.restore();
        openMock.mock.restore();
        nowMock.mock.restore();

        const page3 = await listClaudeConversations({ ...baseArgs2, cursor: page2.next_cursor });
        assert.deepEqual(page3.conversations.map(c => c.session_id).sort(), [id2, id3]);
        assert.equal(page3.next_cursor, null);
      } finally {
        lstatMock.mock.restore();
        readdirMock.mock.restore();
      }
    } finally {
      openMock.mock.restore();
      nowMock.mock.restore();
    }
  }
});

test('R7#7: WindowsProcessHelper does not spawn an orphaned cold helper on shared or parent-derived AbortSignal aborts', async () => {
  // 1. Direct shared AbortSignal across active + queued jobs.
  {
    const { spawned, helper } = fakeHelper(() => null);
    try {
      const controller = new AbortController();
      const first = helper.query(101, controller.signal);
      const second = helper.query(102, controller.signal);
      await new Promise(setImmediate); // Let helper emit 'R' and start first.
      assert.equal(spawned.length, 1);
      controller.abort();
      await assert.rejects(first, { transient: true });
      await assert.rejects(second, { transient: true });
      await new Promise(setImmediate);
      assert.equal(spawned[0].child.killed, true);
      assert.equal(spawned.length, 1, 'shared AbortSignal abort must not spawn an orphaned second PowerShell helper');
    } finally { helper.stop(); }
  }

  // 2. Sibling child AbortControllers driven by one parent AbortSignal (e.g. concurrent inquire() calls).
  {
    const { spawned, helper } = fakeHelper(() => null);
    try {
      const parent = new AbortController();
      const child1 = new AbortController();
      const child2 = new AbortController();
      parent.signal.addEventListener('abort', () => child1.abort(parent.signal.reason), { once: true });
      parent.signal.addEventListener('abort', () => child2.abort(parent.signal.reason), { once: true });
      const first = helper.query(201, child1.signal);
      const second = helper.query(202, child2.signal);
      await new Promise(setImmediate);
      assert.equal(spawned.length, 1);
      parent.abort();
      await assert.rejects(first, { transient: true });
      await assert.rejects(second, { transient: true });
      await new Promise(setImmediate);
      assert.equal(spawned[0].child.killed, true);
      assert.equal(spawned.length, 1, 'sibling abort listeners must drain before pump() decides whether to respawn');
    } finally { helper.stop(); }
  }

  // 3. A surviving unrelated queued job still gets a fresh helper after the aborted group drains.
  {
    let silent = true;
    const { spawned, helper } = fakeHelper(pid => silent ? null : `S:${pid}000`);
    try {
      const aborted = new AbortController();
      const survivor = new AbortController();
      const first = helper.query(301, aborted.signal);
      const second = helper.query(302, aborted.signal);
      const third = helper.query(303, survivor.signal);
      await new Promise(setImmediate);
      silent = false;
      aborted.abort();
      await assert.rejects(first, { transient: true });
      await assert.rejects(second, { transient: true });
      assert.deepEqual(await third, { start: '303000' });
      assert.equal(spawned.length, 2);
    } finally { helper.stop(); }
  }
});

test('R7#8: macProcessStart requires exit code 1 with !killed, !signal, empty stdout, and empty stderr before reporting missing', async t => {
  let nextResult;
  const mock = t.mock.method(childProcess, 'execFile', (_file, _args, _opts, cb) => {
    const { error, stdout, stderr } = nextResult;
    queueMicrotask(() => cb(error, stdout, stderr));
  });
  syncBuiltinESMExports();
  try {
    // Definite missing: exit code 1, not killed, no signal, empty stdout & stderr.
    for (const stderr of ['', '  \n', undefined]) {
      nextResult = { error: Object.assign(new Error('no process'), { code: 1, killed: false, signal: null }), stdout: ' \n', stderr };
      assert.deepEqual(await readProcessStart(999, { platform: 'darwin' }), { missing: true });
    }

    // Non-empty stderr on exit code 1 must be treated as transient, never missing.
    nextResult = { error: Object.assign(new Error('ps failed'), { code: 1, killed: false, signal: null }), stdout: '', stderr: 'ps: operation not permitted\n' };
    await assert.rejects(readProcessStart(999, { platform: 'darwin' }), error => error.transient === true);

    // killed === true or signal set on exit code 1 must be treated as transient, never missing.
    nextResult = { error: Object.assign(new Error('ps killed'), { code: 1, killed: true, signal: null }), stdout: '', stderr: '' };
    await assert.rejects(readProcessStart(999, { platform: 'darwin' }), error => error.transient === true);

    nextResult = { error: Object.assign(new Error('ps signaled'), { code: 1, killed: false, signal: 'SIGTERM' }), stdout: '', stderr: '' };
    await assert.rejects(readProcessStart(999, { platform: 'darwin' }), error => error.transient === true);

    // ENOENT remains permanent and success returns trimmed start time.
    nextResult = { error: Object.assign(new Error('missing ps'), { code: 'ENOENT' }), stdout: '', stderr: '' };
    await assert.rejects(readProcessStart(999, { platform: 'darwin' }), error => error.permanent === true);

    nextResult = { error: null, stdout: '  Thu Oct  8 02:03:04 2026 \n', stderr: '' };
    assert.deepEqual(await readProcessStart(999, { platform: 'darwin' }), { start: 'Thu Oct  8 02:03:04 2026' });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('R8 [C7 P1-1]: WindowsProcessHelper killOnAbort:false splices queued jobs, abandons active jobs without restart, preserves 1:1 framing, and caps stalled placeholders', async () => {
  // 1. Queued job with killOnAbort:false splices out immediately without killing helper or writing its PID.
  {
    const written = [];
    const pendingReplies = [];
    const spawned = [];
    const helper = new testing.WindowsProcessHelper({
      idleMs: 60_000,
      spawnImpl() {
        const child = new EventEmitter();
        child.pid = 9000 + spawned.length + 1;
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.killed = false;
        child.refCount = 0;
        child.ref = () => { child.refCount++; };
        child.unref = () => { child.refCount = Math.max(0, child.refCount - 1); };
        child.kill = () => { child.killed = true; };
        child.stdin.write = line => {
          const pid = Number(line.trim());
          written.push(pid);
          pendingReplies.push(() => child.stdout.emit('data', `S:${pid}000\r\n`));
        };
        spawned.push(child);
        queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
        return child;
      },
    });
    try {
      const q1 = helper.query(101);
      const ac2 = new AbortController();
      const q2 = helper.query(102, ac2.signal, { killOnAbort: false });
      const q3 = helper.query(103);
      await new Promise(setImmediate); // Helper ready and 101 written.
      assert.deepEqual(written, [101]);

      const reason = new Error('lock released');
      ac2.abort(reason);
      await assert.rejects(q2, err => err.transient === true && err.cause === reason);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].killed, false);

      // Flush reply for 101; 103 must be written next (102 was spliced out and never written).
      pendingReplies.shift()();
      assert.deepEqual(await q1, { start: '101000' });
      assert.deepEqual(written, [101, 103]);
      pendingReplies.shift()();
      assert.deepEqual(await q3, { start: '103000' });
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].killed, false);
    } finally { helper.stop(); }
  }

  // 2. Active in-flight job with killOnAbort:false settles immediately without killing helper,
  //    silently discards its late reply line, and aligns 1:1 framing for the next queued query!
  {
    const written = [];
    const pendingReplies = [];
    const spawned = [];
    const helper = new testing.WindowsProcessHelper({
      idleMs: 60_000,
      abandonedMs: 5_000,
      spawnImpl() {
        const child = new EventEmitter();
        child.pid = 9100 + spawned.length + 1;
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.killed = false;
        child.refCalls = 0;
        child.unrefCalls = 0;
        child.ref = () => { child.refCalls++; };
        child.unref = () => { child.unrefCalls++; };
        child.kill = () => { child.killed = true; };
        child.stdin.write = line => {
          const pid = Number(line.trim());
          written.push(pid);
          pendingReplies.push(() => child.stdout.emit('data', `S:${pid}000\r\n`));
        };
        spawned.push(child);
        queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
        return child;
      },
    });
    try {
      const ac1 = new AbortController();
      const q1 = helper.query(201, ac1.signal, { killOnAbort: false });
      await new Promise(setImmediate); // 201 is now active and written to stdin.
      assert.deepEqual(written, [201]);
      const unrefsBefore = spawned[0].unrefCalls;

      // Abort active 201 with killOnAbort:false while queue is empty -> settles immediately, unrefs child, does NOT kill.
      ac1.abort();
      await assert.rejects(q1, { transient: true });
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].killed, false);
      assert.ok(spawned[0].unrefCalls > unrefsBefore, 'abandoned placeholder with empty queue must unref child');

      // Enqueue 202 while 201's reply is still in-flight -> must NOT write 202 until 201's reply line is consumed!
      const refsBefore = spawned[0].refCalls;
      const q2 = helper.query(202);
      assert.deepEqual(written, [201]);
      assert.ok(spawned[0].refCalls > refsBefore, 'queued follower behind abandoned placeholder must re-ref child');

      // Emit late reply for abandoned 201 -> silently discarded, immediately writes 202!
      pendingReplies.shift()();
      assert.deepEqual(written, [201, 202]);

      // Emit reply for 202 -> delivered cleanly to q2 with zero restart!
      pendingReplies.shift()();
      assert.deepEqual(await q2, { start: '202000' });
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].killed, false);
      assert.equal(spawned[0].pid, 9101);
    } finally { helper.stop(); }
  }

  // 3. Stalled abandoned placeholder hits abandonedMs safety cap, kills stalled helper, fails queued follower, and allows respawn.
  {
    let stallFirst = true;
    const spawned = [];
    const helper = new testing.WindowsProcessHelper({
      idleMs: 60_000,
      abandonedMs: 40,
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.killed = false;
        child.kill = () => { child.killed = true; };
        child.stdin.write = line => {
          const pid = Number(line.trim());
          if (!stallFirst) queueMicrotask(() => child.stdout.emit('data', `S:${pid}000\r\n`));
        };
        spawned.push(child);
        queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
        return child;
      },
    });
    try {
      const ac = new AbortController();
      const q1 = helper.query(301, ac.signal, { killOnAbort: false });
      await new Promise(setImmediate);
      ac.abort();
      await assert.rejects(q1, { transient: true });
      assert.equal(spawned[0].killed, false);

      const q2 = helper.query(302);
      await assert.rejects(q2, { transient: true });
      assert.equal(spawned[0].killed, true, 'stalled abandoned placeholder must kill helper after safety cap');

      stallFirst = false;
      assert.deepEqual(await helper.query(303), { start: '303000' });
      assert.equal(spawned.length, 2);
    } finally { helper.stop(); }
  }

  // 4. Malformed reply to an abandoned placeholder kills helper and recovers cleanly on next query.
  {
    let badOnce = true;
    const spawned = [];
    const pendingReplies = [];
    const helper = new testing.WindowsProcessHelper({
      idleMs: 60_000,
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.killed = false;
        child.kill = () => { child.killed = true; };
        child.stdin.write = line => {
          const pid = Number(line.trim());
          if (badOnce) {
            badOnce = false;
            pendingReplies.push(() => child.stdout.emit('data', 'CORRUPT_LINE\r\n'));
          } else {
            queueMicrotask(() => child.stdout.emit('data', `S:${pid}000\r\n`));
          }
        };
        spawned.push(child);
        queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
        return child;
      },
    });
    try {
      const ac = new AbortController();
      const q1 = helper.query(401, ac.signal, { killOnAbort: false });
      await new Promise(setImmediate);
      ac.abort();
      await assert.rejects(q1, { transient: true });
      pendingReplies.shift()();
      assert.equal(spawned[0].killed, true);
      assert.deepEqual(await helper.query(402), { start: '402000' });
      assert.equal(spawned.length, 2);
    } finally { helper.stop(); }
  }
});

test('R8 [C5 P2-5]: WindowsProcessHelper.start catches invalid SystemRoot as permanent error without synchronous throw or transient retry', async () => {
  const prevEntries = Object.keys(process.env)
    .filter(k => k.toUpperCase() === 'SYSTEMROOT')
    .map(k => [k, process.env[k]]);
  for (const [k] of prevEntries) delete process.env[k];
  process.env.SystemRoot = 'relative\\bad\\root';
  let spawnCalls = 0;
  const helper = new testing.WindowsProcessHelper({
    spawnImpl() {
      spawnCalls++;
      throw new Error('spawnImpl must not be called when pinnedPowerShellPath fails');
    },
  });
  try {
    await assert.rejects(
      helper.query(process.pid),
      err => err.permanent === true && err.transient !== true && err.message === 'PowerShell path is unavailable.',
    );
    assert.equal(spawnCalls, 0);

    // verifyClaudeProcess maps the permanent failure directly to kind: 'unavailable' in 1 attempt (no retries).
    let attempts = 0;
    await assert.rejects(
      verifyClaudeProcess(windowsRecord, {
        platform: 'win32',
        hostName: 'fixture',
        probe: (pid, opts) => {
          attempts++;
          return helper.query(pid, opts?.signal);
        },
      }),
      err => err.kind === 'unavailable',
    );
    assert.equal(attempts, 1);
  } finally {
    helper.stop();
    delete process.env.SystemRoot;
    for (const [k, v] of prevEntries) process.env[k] = v;
  }
});

test('R8 [C5 P2-2]: listClaudeConversations rewinds next_cursor when an earlier project fails final verification so no project is skipped or repeated', async t => {
  const fixture = await nativeFixture(t);
  const projectsDir = path.join(fixture.root, 'projects-r8-order');
  const registryDir = path.join(fixture.root, 'empty-reg-r8');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  // Pick two project directory names and order them by sha256 key (keyA < keyB).
  const names = ['proj-alpha', 'proj-beta']
    .map(name => ({ name, key: createHash('sha256').update(name).digest('hex') }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const [projA, projB] = names;
  const dirA = path.join(projectsDir, projA.name);
  const dirB = path.join(projectsDir, projB.name);
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const idA1 = '00000000-0000-4000-8000-000000000101';
  const idB1 = '00000000-0000-4000-8000-000000000201';
  const idB2 = '00000000-0000-4000-8000-000000000202';
  const fileA1 = path.join(dirA, `${idA1}.jsonl`);
  const fileB1 = path.join(dirB, `${idB1}.jsonl`);
  const fileB2 = path.join(dirB, `${idB2}.jsonl`);
  for (const [id, file, label] of [[idA1, fileA1, 'A1'], [idB1, fileB1, 'B1'], [idB2, fileB2, 'B2']]) {
    fs.writeFileSync(file, `${JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: label, cwd: fixture.cwd })}\n`);
  }

  const baseArgs = {
    projectsDir,
    registryDir,
    stateDir: fixture.stateDir,
    ownerThreadId: 'owner-r8-order',
    exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
  };
  const decodeCursor = token => JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));

  // Scan finishes projA, reads fileB1 and hits stopAt before fileB2 (so next = { project: projB.key, file: idB2.jsonl }).
  // Then during final verifyDirectory, projA (keyA < next.project!) fails verification.
  let now = performance.now();
  let failFinalProjA = false;
  let alsoFailProjB = false;
  const nowMock = t.mock.method(performance, 'now', () => now);
  const origOpen = fsPromises.open;
  const origLstat = fsPromises.lstat;
  const origReaddirSync = fs.readdirSync;

  const openMock = t.mock.method(fsPromises, 'open', async (target, ...rest) => {
    const handle = await origOpen.call(fsPromises, target, ...rest);
    if (String(target) === fileB1) now += 30_000; // Stop scanNative right after fileB1 -> next points to projB/fileB2.
    return handle;
  });
  const readdirMock = t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    if (String(target) === registryDir) failFinalProjA = true;
    return origReaddirSync.call(fs, target, ...rest);
  });
  const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
    if (failFinalProjA && String(target) === dirA) {
      throw Object.assign(new Error('earlier project disappeared before final verify'), { code: 'ENOENT' });
    }
    if (alsoFailProjB && failFinalProjA && String(target) === dirB) {
      throw Object.assign(new Error('later project also disappeared'), { code: 'ENOENT' });
    }
    return origLstat.call(fsPromises, target, ...rest);
  });
  try {
    // 1. Only earlier project A fails final verification -> next_cursor must rewind to projA (not stay on projB!).
    const page1 = await listClaudeConversations(baseArgs);
    assert.deepEqual(page1.conversations.map(c => c.session_id), [idB1]);
    assert.ok(page1.next_cursor);
    assert.deepEqual(
      { project: decodeCursor(page1.next_cursor).project, file: decodeCursor(page1.next_cursor).file },
      { project: projA.key, file: '' },
    );

    // 2. Both projA and projB fail final verification -> next_cursor must stay at the earliest failed project (projA).
    // Rewrite fileB1 so metadataCache does not bypass fsPromises.open on the second scan.
    fs.writeFileSync(fileB1, `${JSON.stringify({ type: 'custom-title', sessionId: idB1, customTitle: 'B1-v2', cwd: fixture.cwd })}\n`);
    failFinalProjA = false;
    alsoFailProjB = true;
    const pageBoth = await listClaudeConversations(baseArgs);
    assert.deepEqual(pageBoth.conversations, []);
    assert.ok(pageBoth.next_cursor);
    assert.deepEqual(
      { project: decodeCursor(pageBoth.next_cursor).project, file: decodeCursor(pageBoth.next_cursor).file },
      { project: projA.key, file: '' },
    );

    // 3. Resuming from rewound cursor cleanly yields all remaining projects without skipping projA or repeating after disappearance.
    lstatMock.mock.restore();
    readdirMock.mock.restore();
    openMock.mock.restore();
    nowMock.mock.restore();

    const resumedRestored = await listClaudeConversations({ ...baseArgs, cursor: page1.next_cursor });
    assert.deepEqual(resumedRestored.conversations.map(c => c.session_id).sort(), [idA1, idB1, idB2]);
    assert.equal(resumedRestored.next_cursor, null);

    // If projA actually disappeared between pages, resuming from projA.key advances cleanly to projB without skipping projB.
    fs.rmSync(dirA, { recursive: true, force: true });
    const resumedDeleted = await listClaudeConversations({ ...baseArgs, cursor: page1.next_cursor });
    assert.deepEqual(resumedDeleted.conversations.map(c => c.session_id).sort(), [idB1, idB2]);
    assert.equal(resumedDeleted.next_cursor, null);
  } finally {
    lstatMock.mock.restore();
    readdirMock.mock.restore();
    openMock.mock.restore();
    nowMock.mock.restore();
  }
});

test('R8 [C5 P2-3]: historyMetadata re-verifies projectIdentity on sidecar DIRECTORY_CHANGED and before trailing lstat(file)', async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'empty-reg-sidecar');
  fs.mkdirSync(registryDir, { recursive: true });
  const sessionId = '00000000-0000-4000-8000-000000000301';

  // 1. Project directory changes during sidecarTitle -> propagates DIRECTORY_CHANGED (project warning only, no sidecar fallback warning).
  {
    const projectsDir = path.join(fixture.root, 'projects-sidecar-proj-changed');
    const projectDir = path.join(projectsDir, 'proj-1');
    const sidecarDir = path.join(projectDir, sessionId);
    fs.mkdirSync(sidecarDir, { recursive: true });
    const jsonlFile = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(jsonlFile, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Fallback', cwd: fixture.cwd })}\n`);
    fs.writeFileSync(path.join(sidecarDir, 'custom-title.json'), JSON.stringify({ customTitle: 'Sidecar' }));

    let openedJsonl = false;
    const origOpen = fsPromises.open;
    const origLstat = fsPromises.lstat;
    const openMock = t.mock.method(fsPromises, 'open', async (target, ...rest) => {
      if (String(target) === jsonlFile) openedJsonl = true;
      return origOpen.call(fsPromises, target, ...rest);
    });
    const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
      if (openedJsonl && String(target) === projectDir) {
        throw Object.assign(new Error('project gone during sidecar'), { code: 'ENOENT' });
      }
      return origLstat.call(fsPromises, target, ...rest);
    });
    try {
      const res = await listClaudeConversations({
        projectsDir,
        registryDir,
        stateDir: fixture.stateDir,
        ownerThreadId: 'owner-sidecar-1',
        exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
      });
      assert.deepEqual(res.conversations, []);
      assert.ok(res.warnings.some(w => /project metadata directories changed/.test(w)));
      assert.equal(res.warnings.some(w => /custom title metadata/.test(w)), false, 'project DIRECTORY_CHANGED must not emit sidecar title warning');
    } finally {
      lstatMock.mock.restore();
      openMock.mock.restore();
    }
  }

  // 2. Only the <sessionId> sidecar subfolder changes while projectIdentity stays intact -> keeps fallback title + sidecar warning.
  {
    const projectsDir = path.join(fixture.root, 'projects-sidecar-folder-changed');
    const projectDir = path.join(projectsDir, 'proj-2');
    const sidecarDir = path.join(projectDir, sessionId);
    fs.mkdirSync(sidecarDir, { recursive: true });
    const jsonlFile = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(jsonlFile, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Fallback OK', cwd: fixture.cwd })}\n`);
    fs.writeFileSync(path.join(sidecarDir, 'custom-title.json'), JSON.stringify({ customTitle: 'Sidecar' }));

    let sidecarLstats = 0;
    const origLstat = fsPromises.lstat;
    const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
      if (String(target) === sidecarDir) {
        sidecarLstats++;
        // First lstat succeeds (directoryIdentity initial stat); second lstat (verifyDirectory(folderIdentity)) fails -> DIRECTORY_CHANGED on sidecar folder only!
        if (sidecarLstats >= 2) throw Object.assign(new Error('sidecar folder vanished'), { code: 'ENOENT' });
      }
      return origLstat.call(fsPromises, target, ...rest);
    });
    try {
      const res = await listClaudeConversations({
        projectsDir,
        registryDir,
        stateDir: fixture.stateDir,
        ownerThreadId: 'owner-sidecar-2',
        exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
      });
      assert.equal(res.conversations.length, 1);
      assert.equal(res.conversations[0].title, 'Fallback OK');
      assert.ok(res.warnings.some(w => /custom title metadata/.test(w)));
      assert.equal(res.warnings.some(w => /project metadata directories changed/.test(w)), false);
    } finally {
      lstatMock.mock.restore();
    }
  }

  // 3. Project directory disappears after sidecarTitle throws ENOENT -> verifyDirectory(projectIdentity)
  //    runs BEFORE trailing fs.lstat(file), reporting project DIRECTORY_CHANGED instead of file-skipped warning.
  {
    const projectsDir = path.join(fixture.root, 'projects-sidecar-trailing-lstat');
    const projectDir = path.join(projectsDir, 'proj-3');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlFile = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(jsonlFile, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Title', cwd: fixture.cwd })}\n`);

    let sidecarFolderChecked = false;
    let trailingFileLstatCalled = false;
    const sidecarDir = path.join(projectDir, sessionId);
    const origLstat = fsPromises.lstat;
    const lstatMock = t.mock.method(fsPromises, 'lstat', async (target, ...rest) => {
      if (String(target) === sidecarDir) {
        sidecarFolderChecked = true;
        throw Object.assign(new Error('no sidecar'), { code: 'ENOENT' });
      }
      if (sidecarFolderChecked && String(target) === projectDir) {
        throw Object.assign(new Error('project removed before trailing file lstat'), { code: 'ENOENT' });
      }
      if (sidecarFolderChecked && String(target) === jsonlFile) {
        trailingFileLstatCalled = true;
      }
      return origLstat.call(fsPromises, target, ...rest);
    });
    try {
      const res = await listClaudeConversations({
        projectsDir,
        registryDir,
        stateDir: fixture.stateDir,
        ownerThreadId: 'owner-sidecar-3',
        exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
      });
      assert.deepEqual(res.conversations, []);
      assert.equal(trailingFileLstatCalled, false, 'trailing lstat(file) must not run after projectIdentity disappeared');
      assert.ok(res.warnings.some(w => /project metadata directories changed/.test(w)));
      assert.equal(res.warnings.some(w => /conversation metadata was unreadable/.test(w)), false);
    } finally {
      lstatMock.mock.restore();
    }
  }
});

test('R8 [C5 P2-4]: sendToClaude checks throwIfStopped(signal) after mod-inbox fallback before opening native socket', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions-r8-fallback');
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const sessionId = randomUUID();
  const token = '7'.repeat(32);
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd: fixture.cwd,
    name: 'Fallback Stop Check',
    status: 'idle',
    statusUpdatedAt: Date.now(),
  }));
  const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: token,
    [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart,
    pidDomain,
  }));
  // Create empty claude-mod-inbox directory so sendToClaudeMod checks registration and returns null (fallback).
  const modDir = path.join(fixture.stateDir, 'claude-mod-inbox');
  fs.mkdirSync(modDir, { recursive: true, mode: 0o700 });

  const resolved = await resolveClaudeSession(sessionId, {
    registryDir,
    probe: async () => ({ start: procStart }),
  });

  let now = 50_000;
  const nowMock = t.mock.method(performance, 'now', () => now);
  const call = startCall({ deadlineMs: 10_000, startedAt: now });
  let nativeSocketConnects = 0;
  const origConnect = net.connect;
  const connectMock = t.mock.method(net, 'connect', (...args) => {
    nativeSocketConnects++;
    return origConnect.apply(net, args);
  });
  const origLstatSync = fs.lstatSync;
  const lstatMock = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
    // Advance monotonic clock past deadline right as sendToClaudeMod probes modDir (so it returns null with signal.aborted still false!).
    if (String(target) === modDir) now += 15_000;
    return origLstatSync.call(fs, target, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      sendToClaude({
        ...resolved,
        message: 'Must not fall back after deadline',
        signal: call.signal,
        stateDir: fixture.stateDir,
        probe: async () => ({ start: procStart }),
      }),
      err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
    );
    assert.equal(nativeSocketConnects, 0, 'native socket must never be opened when signal expired during mod fallback');
  } finally {
    lstatMock.mock.restore();
    connectMock.mock.restore();
    syncBuiltinESMExports();
    call.dispose();
    nowMock.mock.restore();
  }
});

test('R9 [C5 P2-1]: WindowsProcessHelper synchronous batch abort of >=3 sibling controllers spawns zero unnecessary cold helpers', async () => {
  // 1. All 4 controllers aborted synchronously while J1 is active -> zero replacement spawns!
  {
    const { spawned, helper } = fakeHelper(() => null);
    try {
      const controllers = Array.from({ length: 4 }, () => new AbortController());
      const queries = controllers.map((c, idx) => helper.query(idx + 1, c.signal));
      await new Promise(setImmediate); // Helper is ready and J1 is active; J2..J4 are queued.
      assert.equal(spawned.length, 1);

      for (const c of controllers) c.abort();
      for (const q of queries) await assert.rejects(q, { transient: true });
      await new Promise(setImmediate);
      assert.equal(spawned.length, 1, 'batch abort of >=3 siblings must not spawn a cold PowerShell process');
      assert.equal(spawned[0].child.killed, true);
    } finally {
      helper.stop();
    }
  }

  // 2. Partial synchronous batch abort (J1, J2 aborted while J3 stays live) spawns exactly one replacement helper for J3.
  {
    let allowReply = false;
    const { spawned, helper } = fakeHelper(pid => (allowReply ? `S:${pid}000` : null));
    try {
      const c1 = new AbortController();
      const c2 = new AbortController();
      const c3 = new AbortController();
      const q1 = helper.query(11, c1.signal);
      const q2 = helper.query(12, c2.signal);
      const q3 = helper.query(13, c3.signal);
      await new Promise(setImmediate);
      assert.equal(spawned.length, 1);

      allowReply = true;
      c1.abort();
      c2.abort();
      await assert.rejects(q1, { transient: true });
      await assert.rejects(q2, { transient: true });
      assert.deepEqual(await q3, { start: '13000' });
      assert.equal(spawned.length, 2, 'remaining live sibling must spawn exactly one replacement helper');
    } finally {
      helper.stop();
    }
  }
});

test('R9 [C5 P1-4]: early transport drop mid-verifyTarget immediately aborts verifyClaudeProcess probe chain on both mod and native transports', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const { createClaudeModInbox } = await import('../lib/providers/claude/mod-inbox.mjs');
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions-r9-verify-abort');
  fs.mkdirSync(registryDir, { recursive: true });
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const token = '8'.repeat(32);
  const sessionId = randomUUID();

  // 1. Native pipe transport: server closes socket mid-verifyTarget -> active probe aborts immediately on attempt 1 (no 45s retry chain).
  {
    let serverSocket;
    let onConn;
    const connected = new Promise(resolve => { onConn = resolve; });
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\LOCAL\\r9-abort-${randomUUID().replaceAll('-', '')}`
      : path.join(os.tmpdir(), `r9-abort-${randomUUID().slice(0, 10)}.sock`);
    const srv = net.createServer(sock => { serverSocket = sock; onConn(); });
    await new Promise(resolve => srv.listen(pipePath, resolve));
    t.after(() => { serverSocket?.destroy(); srv.close(); });

    fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId, entrypoint: 'cli', procStart, pidDomain,
      messagingSocketPath: pipePath, cwd: fixture.cwd, name: 'Native Drop Test', status: 'idle',
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipePath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
      peerToken: token, [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart, pidDomain,
    }));

    const resolved = await resolveClaudeSession(sessionId, { registryDir, probe: async () => ({ start: procStart }) });
    let probeCalls = 0;
    let probeAborted = false;
    let inProbe;
    const probeStarted = new Promise(resolve => { inProbe = resolve; });
    const hungProbe = (_pid, { signal } = {}) => {
      probeCalls++;
      inProbe();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          probeAborted = true;
          reject(Object.assign(new Error('probe aborted'), { transient: true }));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    };

    const sending = sendToClaude({ ...resolved, message: 'Native drop mid-verify', probe: hungProbe });
    await Promise.all([connected, probeStarted]);
    serverSocket.end();
    await assert.rejects(sending, err => err.reason === 'target_unavailable' && err.deliveryUnknown === false);
    await new Promise(setImmediate);
    assert.equal(probeAborted, true, 'native transport drop must immediately abort active probe signal');
    assert.equal(probeCalls, 1, 'aborted verifyTarget must not loop through 3x15s inquire retries');
  }

  // 2. Mod transport: mod server closes mid-verifyTarget -> active probe aborts immediately on attempt 1.
  {
    const pipe = await mockPipe(t);
    fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId, entrypoint: 'cli', procStart, pidDomain,
      messagingSocketPath: pipe.pipePath, cwd: fixture.cwd, name: 'Mod Drop Test', status: 'idle',
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
      peerToken: token, [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart, pidDomain,
    }));
    const resolved = await resolveClaudeSession(sessionId, { registryDir, probe: async () => ({ start: procStart }) });
    const inbox = createClaudeModInbox(fixture.stateDir, resolved);
    await inbox.ready();

    let probeCalls = 0;
    let probeAborted = false;
    let inProbe;
    const probeStarted = new Promise(resolve => { inProbe = resolve; });
    const hungProbe = (_pid, { signal } = {}) => {
      probeCalls++;
      inProbe();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          probeAborted = true;
          reject(Object.assign(new Error('mod probe aborted'), { transient: true }));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    };

    const sending = sendToClaude({
      ...resolved,
      stateDir: fixture.stateDir,
      message: 'Mod drop mid-verify',
      probe: hungProbe,
    });
    await probeStarted;
    const rejected = assert.rejects(sending, err => err.reason === 'target_unverified' && !err.deliveryUnknown);
    await inbox.close();
    await rejected;
    await new Promise(setImmediate);
    assert.equal(probeAborted, true, 'mod transport drop must immediately abort active probe signal');
    assert.equal(probeCalls, 1, 'aborted mod verifyTarget must not loop through 3x15s inquire retries');
  }
});

test('R9 [C5 P2-2]: native sendToClaude checks throwIfStopped before socket connect and classifies deadlineBinding connect timeouts as CallDeadlineError', async t => {
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r9-deadline-${randomUUID().replaceAll('-', '')}`
    : `/tmp/r9-deadline-${randomUUID().slice(0, 10)}.sock`;
  const token = '9'.repeat(32);

  // 1. Direct/handoff sendToClaude without stateDir checks monotonically expired signal before opening socket.
  {
    let now = 80_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 5_000, startedAt: now });
    let connects = 0;
    const connectMock = t.mock.method(net, 'connect', () => {
      connects++;
      return new EventEmitter();
    });
    syncBuiltinESMExports();
    try {
      now += 6_000; // Expired monotonically before signal.aborted flipped.
      await assert.rejects(
        sendToClaude({ socketPath: pipePath, token, message: 'expired direct send', signal: call.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.equal(connects, 0);
    } finally {
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. Tight fractional deadline (<= MAX_CONNECT_MS) rounds up with Math.ceil and classifies early connect timer firing as CallDeadlineError, never target_busy.
  {
    let now = 90_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 50.4, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const recordedDelays = [];
    let capturedEarly = false;
    const connectMock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      recordedDelays.push(delay);
      if (delay === 51 && !capturedEarly) {
        capturedEarly = true;
        return origSetTimeout(() => {
          // Advance only 49ms so remainingMs(signal) is still +1.4ms > 0 and signal.aborted is false.
          now += 49;
          fn();
        }, 15);
      }
      return origSetTimeout(fn, delay, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        sendToClaude({ socketPath: pipePath, token, message: 'tight deadline connect', signal: call.signal }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.ok(recordedDelays.includes(51), `expected Math.ceil(50.4)=51ms connect delay, saw ${JSON.stringify(recordedDelays)}`);
      assert.equal(capturedEarly, true);
    } finally {
      timeoutMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. When remainingMs(signal) > MAX_CONNECT_MS (deadlineBinding is false), connect timeout still reports target_busy.
  {
    let now = 100_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 50_000, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const connectMock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (delay === 10_000) return origSetTimeout(fn, 15);
      return origSetTimeout(fn, delay, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        sendToClaude({ socketPath: pipePath, token, message: 'non-binding connect timeout', signal: call.signal }),
        err => err.reason === 'target_busy' && err.deliveryUnknown === false,
      );
    } finally {
      timeoutMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R10 [C5 P2-1]: native sendToClaude createVerifyScope adds 1ms headroom so IEEE-754 1-ULP rounding never breaks parentBinds', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions-r10-ulp');
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const sessionId = randomUUID();
  const token = 'a'.repeat(32);
  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId, entrypoint: 'cli', procStart, pidDomain,
    messagingSocketPath: pipe.pipePath, cwd: fixture.cwd, name: 'ULP Check', status: 'idle',
  }));
  const keyHash = createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: token, [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart, pidDomain,
  }));

  const resolved = await resolveClaudeSession(sessionId, { registryDir, probe: async () => ({ start: procStart }) });

  // Exact IEEE-754 pair where verifyStartedAt + (parentDeadline - verifyStartedAt) < parentDeadline
  // and remainingMs < 15_000 so inquire()'s attempt signal inherits parentDeadline directly.
  let now = 2000;
  const nowMock = t.mock.method(performance, 'now', () => now);
  const call = startCall({ startedAt: 2000, deadlineMs: 10144.9 });
  assert.equal(deadlineOf(call.signal), 12144.9);
  assert.ok(2048.3 + (12144.9 - 2048.3) < 12144.9, 'sanity check IEEE-754 1-ULP underflow');

  let capturedDeadline;
  try {
    now = 2048.3;
    const res = await sendToClaude({
      ...resolved,
      message: 'IEEE-754 headroom test',
      signal: call.signal,
      probe: async (_pid, { signal }) => {
        capturedDeadline = deadlineOf(signal);
        return { start: procStart };
      },
    });
    assert.equal(res.status, 'written');
    assert.equal(
      capturedDeadline,
      deadlineOf(call.signal),
      'native createVerifyScope must preserve exact parentDeadline under IEEE-754 1-ULP rounding',
    );
  } finally {
    call.dispose();
    nowMock.mock.restore();
  }
});

test('R10 [C5 P2-2]: verifyClaudeProcess rejects malformed macOS procStart fast as invalid before calling probe', async () => {
  for (const badProcStart of [
    '133700000000000000',
    'not-a-ps-date',
    'Thu Oct  8 02:03:04 2026\n',
    '2026-10-08T02:03:04Z',
    'Thu Oct 99 02:03:04 2026',
  ]) {
    const probe = counted(() => assert.fail(`malformed darwin procStart ${JSON.stringify(badProcStart)} must not probe`));
    await assert.rejects(
      verifyClaudeProcess({ ...darwinRecord, procStart: badProcStart }, { platform: 'darwin', hostName: 'fixture', probe }),
      error => error.kind === 'invalid' && /another computer or has invalid creation metadata/.test(error.message),
    );
    assert.equal(probe.calls, 0);
  }
});

test('R10 [C5 P2-3]: sessions.mjs readRegularJson skips Atomics.wait retries when corrupt JSON has a future mtime (backward NTP jump)', async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions-r10-ntp');
  fs.mkdirSync(registryDir, { recursive: true });
  const recordPath = path.join(registryDir, `${process.pid}.json`);
  fs.writeFileSync(recordPath, '{"pid":');
  const futureDate = new Date(Date.now() + 10_000);
  fs.utimesSync(recordPath, futureDate, futureDate);

  const waits = t.mock.method(Atomics, 'wait', () => assert.fail('future-mtime corrupt registry JSON must not stall via Atomics.wait'));
  let opens = 0;
  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === recordPath) opens++;
    return origOpen.call(fs, file, ...rest);
  });
  try {
    assert.equal(callerSessionId({ registryDir, parentPid: process.pid }), null);
    assert.equal(opens, 1);
    assert.equal(waits.mock.callCount(), 0);
  } finally {
    openMock.mock.restore();
    waits.mock.restore();
  }
});

test('R10 [CI macOS]: WindowsProcessHelper refs abandonedMs timer while live followers wait and unrefs it whenever the queue empties', async () => {
  let stallFirst = true;
  const spawned = [];
  const helper = new testing.WindowsProcessHelper({
    idleMs: 60_000,
    abandonedMs: 40,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stdin = new EventEmitter();
      child.stdin.end = () => {};
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.stdin.write = line => {
        const pid = Number(line.trim());
        if (!stallFirst) queueMicrotask(() => child.stdout.emit('data', `S:${pid}000\r\n`));
      };
      spawned.push(child);
      queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
      return child;
    },
  });
  try {
    const ac1 = new AbortController();
    const q1 = helper.query(501, ac1.signal, { killOnAbort: false });
    await new Promise(setImmediate);

    // 1. Abandon active job with empty queue -> abandonedMs timer stays unref'd so idle process can exit.
    ac1.abort();
    await assert.rejects(q1, { transient: true });
    assert.equal(helper.active?.abandoned, true);
    assert.equal(helper.active.timer.hasRef(), false, 'abandoned placeholder with empty queue must keep timer unref’d');

    // 2. Enqueue a live follower -> timer must be ref'd to keep the event loop alive until abandonedMs or reply.
    const ac2 = new AbortController();
    const q2 = helper.query(502, ac2.signal);
    assert.equal(helper.active.timer.hasRef(), true, 'enqueuing behind abandoned placeholder must ref abandonedMs timer');

    // 3. Abort the follower so queue empties again -> timer must be unref'd again.
    ac2.abort();
    await assert.rejects(q2, { transient: true });
    assert.equal(helper.active?.abandoned, true);
    assert.equal(helper.active.timer.hasRef(), false, 'emptying queue while abandoned placeholder remains active must unref timer');

    // 4. Enqueue another live follower -> timer refs again and fires after 40ms to reject q3 and kill stalled helper.
    const q3 = helper.query(503);
    assert.equal(helper.active.timer.hasRef(), true);
    await assert.rejects(q3, { transient: true });
    assert.equal(spawned[0].killed, true);

    stallFirst = false;
    assert.deepEqual(await helper.query(504), { start: '504000' });
    assert.equal(spawned.length, 2);
  } finally {
    helper.stop();
  }
});

test('R13 [C5 P2-1]: probeClaudeInbox omits local timeout when deadlineBinding and guards non-binding timeout against monotonic deadline expiry', async t => {
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r13-probe-${randomUUID().replaceAll('-', '')}`
    : `/tmp/r13-probe-${randomUUID().slice(0, 10)}.sock`;

  // 1. deadlineBinding (rem <= timeoutMs): omits local setTimeout and lets signal's BRIDGE_DEADLINE abort reject with CallDeadlineError.
  {
    let now = 10_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 250.4, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const probeDelays = [];
    const connectMock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      probeDelays.push(delay);
      return origSetTimeout(fn, delay, ...rest);
    });
    syncBuiltinESMExports();
    const keepAlive = origSetTimeout(() => {}, 5_000);
    try {
      const probing = probeClaudeInbox({ socketPath: pipePath, signal: call.signal, timeoutMs: 1000 });
      const rejected = assert.rejects(
        probing,
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.deepEqual(probeDelays, [], 'deadlineBinding probeClaudeInbox must not arm a competing local timeout');
      now += 300;
      await rejected;
    } finally {
      clearTimeout(keepAlive);
      timeoutMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 2. Non-binding timeoutMs: rounds fractional delay up with Math.max(1, Math.ceil(timeoutMs)) and reports target_unverified while deadline remains.
  {
    let now = 20_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 10_000, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const probeDelays = [];
    const connectMock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      probeDelays.push(delay);
      return origSetTimeout(fn, delay, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        probeClaudeInbox({ socketPath: pipePath, signal: call.signal, timeoutMs: 0.4 }),
        err => err.reason === 'target_unverified',
      );
      assert.deepEqual(probeDelays, [1], 'fractional timeoutMs must round up to at least 1ms');
    } finally {
      timeoutMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. Non-binding timeoutMs whose callback runs after monotonic deadline elapsed (signal.aborted still false) reports CallDeadlineError.
  {
    let now = 30_000;
    const nowMock = t.mock.method(performance, 'now', () => now);
    const call = startCall({ deadlineMs: 10_000, startedAt: now });
    const origSetTimeout = globalThis.setTimeout;
    const connectMock = t.mock.method(net, 'connect', () => Object.assign(new EventEmitter(), { destroy() {} }));
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
      if (delay === 25) {
        return origSetTimeout(() => {
          now += 15_000; // Monotonic deadline passed while startCall's 10 s timer has not fired.
          fn();
        }, 15);
      }
      return origSetTimeout(fn, delay, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        probeClaudeInbox({ socketPath: pipePath, signal: call.signal, timeoutMs: 25 }),
        err => err instanceof CallDeadlineError && err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
    } finally {
      timeoutMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R13 [C5 P2-4]: claudeProvider.listPanelCatalog resolves CLAUDE_CONFIG_DIR case-insensitively with last-key precedence on Windows and case-sensitively on POSIX', async t => {
  const fixture = await nativeFixture(t);
  const fakeHome = path.join(fixture.root, 'fake-home');
  const dirA = path.join(fixture.root, 'claude-cfg-a');
  const dirB = path.join(fixture.root, 'claude-cfg-b');
  const absentRegistry = path.join(fixture.root, 'absent-registry');

  const seedProject = (configDir, sessionId, title) => {
    const projectDir = path.join(configDir, 'projects', 'proj-env');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: title, cwd: fixture.cwd })}\n`,
    );
  };

  const homeId = randomUUID();
  const idA = randomUUID();
  const idB = randomUUID();
  seedProject(path.join(fakeHome, '.claude'), homeId, 'Home Default Title');
  seedProject(dirA, idA, 'Config A Title');
  seedProject(dirB, idB, 'Config B Title');

  const homedirMock = t.mock.method(os, 'homedir', () => fakeHome);
  syncBuiltinESMExports();
  try {
    const runCatalog = (env, platform) => claudeProvider.listPanelCatalog({
      config: { env, platform, registryDir: absentRegistry, stateDir: fixture.stateDir },
      context: {},
      ownerThreadId: 'owner-env-test',
      exchange: { contacts: new Map(), orders: new Map(), warnings: [] },
    });

    // 1. Windows: lowercase claude_config_dir resolves dirA.
    const winLower = await runCatalog({ claude_config_dir: dirA }, 'win32');
    assert.deepEqual(winLower.sessions.map(s => [s.session_id, s.title]), [[idA, 'Config A Title']]);

    // 2. Windows: duplicate case variants honor the last matching key (dirB overrides dirA).
    const winLast = await runCatalog({ CLAUDE_CONFIG_DIR: dirA, Claude_Config_Dir: dirB }, 'win32');
    assert.deepEqual(winLast.sessions.map(s => [s.session_id, s.title]), [[idB, 'Config B Title']]);

    // 3. Windows: trailing empty lowercase override clears earlier CLAUDE_CONFIG_DIR and falls back to homedir/.claude.
    const winCleared = await runCatalog({ CLAUDE_CONFIG_DIR: dirA, claude_config_dir: '' }, 'win32');
    assert.deepEqual(winCleared.sessions.map(s => [s.session_id, s.title]), [[homeId, 'Home Default Title']]);

    // 4. POSIX (darwin): lowercase claude_config_dir is ignored and falls back to homedir/.claude; exact CLAUDE_CONFIG_DIR works.
    const posixLower = await runCatalog({ claude_config_dir: dirA }, 'darwin');
    assert.deepEqual(posixLower.sessions.map(s => [s.session_id, s.title]), [[homeId, 'Home Default Title']]);
    const posixExact = await runCatalog({ CLAUDE_CONFIG_DIR: dirB, claude_config_dir: dirA }, 'darwin');
    assert.deepEqual(posixExact.sessions.map(s => [s.session_id, s.title]), [[idB, 'Config B Title']]);
  } finally {
    homedirMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('R13 [C7 P2-3]: verifyClaudeProcess, readProcessStart, and WindowsProcessHelper enforce MAX_PID (0x7fffffff) and reject malformed/newline PIDs before spawning or writing stdin', async t => {
  const MAX_PID = 0x7fffffff;
  const badPids = [0, -1, 1.5, MAX_PID + 1, Number.MAX_SAFE_INTEGER, NaN, Infinity, '123', '123\n456', '123\r\n456', null, undefined, {}];

  // 1. verifyClaudeProcess rejects > MAX_PID with kind='invalid' before probing on both win32 and darwin, while accepting MAX_PID.
  for (const [platform, baseRecord] of [['win32', windowsRecord], ['darwin', darwinRecord]]) {
    for (const pid of [MAX_PID + 1, Number.MAX_SAFE_INTEGER, '123\n456']) {
      const probe = counted(() => assert.fail(`out-of-range/malformed pid ${JSON.stringify(pid)} must not probe`));
      await assert.rejects(
        verifyClaudeProcess({ ...baseRecord, pid }, { platform, hostName: 'fixture', probe }),
        err => err.kind === 'invalid',
      );
      assert.equal(probe.calls, 0);
    }
    const maxProbe = counted(() => ({ start: baseRecord.procStart }));
    await verifyClaudeProcess({ ...baseRecord, pid: MAX_PID }, { platform, hostName: 'fixture', probe: maxProbe });
    assert.equal(maxProbe.calls, 1, `${platform}: MAX_PID (${MAX_PID}) must be accepted`);
  }

  // 2. WindowsProcessHelper.query rejects malformed/newline/out-of-range PIDs before spawning or writing stdin, and preserves framing on a live helper.
  {
    const writes = [];
    const spawned = [];
    const helper = new testing.WindowsProcessHelper({
      idleMs: 60_000,
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.kill = () => {};
        child.stdin.write = line => {
          writes.push(line);
          queueMicrotask(() => child.stdout.emit('data', `S:${line.trim()}000\r\n`));
        };
        spawned.push(child);
        queueMicrotask(() => child.stdout.emit('data', 'R\r\n'));
        return child;
      },
    });
    try {
      for (const bad of badPids) {
        await assert.rejects(helper.query(bad), err => err.permanent === true);
      }
      assert.equal(spawned.length, 0, 'invalid PIDs must never spawn PowerShell helper');
      assert.deepEqual(writes, []);

      // Start the helper with a valid MAX_PID query, then send bad PIDs and verify stdin never receives them and framing stays intact.
      assert.deepEqual(await helper.query(MAX_PID), { start: `${MAX_PID}000` });
      for (const bad of badPids) {
        await assert.rejects(helper.query(bad), err => err.permanent === true);
      }
      assert.deepEqual(await helper.query(42), { start: '42000' });
      assert.equal(spawned.length, 1);
      assert.deepEqual(writes, [`${MAX_PID}\n`, '42\n']);
    } finally {
      helper.stop();
    }
  }

  // 3. readProcessStart rejects malformed/newline/out-of-range PIDs on both win32 and darwin without invoking spawn or execFile (/bin/ps).
  {
    const spawnMock = t.mock.method(childProcess, 'spawn', () => assert.fail('readProcessStart must not spawn PowerShell for invalid PIDs'));
    const execFileMock = t.mock.method(childProcess, 'execFile', () => assert.fail('readProcessStart must not invoke /bin/ps for invalid PIDs'));
    syncBuiltinESMExports();
    try {
      for (const platform of ['win32', 'darwin']) {
        for (const bad of badPids) {
          await assert.rejects(readProcessStart(bad, { platform }), err => err.permanent === true);
        }
      }
      assert.equal(spawnMock.mock.callCount(), 0);
      assert.equal(execFileMock.mock.callCount(), 0);
    } finally {
      execFileMock.mock.restore();
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      stopProcessProbe();
    }
  }
});

test('R14 [C5 P2-1]: verifiedClaudeSessions breaks with diagnostic budget message on early BRIDGE_DEADLINE abort while remainingMs(budget.signal) > 0', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registryDir, { recursive: true });

  const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const keyStartField = process.platform === 'win32' ? 'procStartFt' : 'procStart';
  const mkSocket = tag => process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\r14-vcs-${tag}-${randomUUID().replaceAll('-', '')}`
    : `/tmp/r14-vcs-${tag}-${randomUUID().slice(0, 8)}.sock`;

  const writeSession = (pid, sessionId, socketPath, statusUpdatedAt, name) => {
    fs.writeFileSync(path.join(registryDir, `${pid}.json`), JSON.stringify({
      pid,
      sessionId,
      entrypoint: 'cli',
      procStart,
      pidDomain,
      messagingSocketPath: socketPath,
      cwd: fixture.cwd,
      name,
      status: 'idle',
      statusUpdatedAt,
    }));
    const keyHash = createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex');
    fs.writeFileSync(path.join(registryDir, `${pid}.${keyHash}.key`), JSON.stringify({
      peerToken: '5'.repeat(32),
      [keyStartField]: procStart,
      pidDomain,
    }));
  };

  writeSession(process.pid, randomUUID(), mkSocket('first'), 5000, 'First hung session');
  writeSession(process.ppid, randomUUID(), mkSocket('second'), 1000, 'Second unchecked session');

  let now = 60_000;
  const nowMock = t.mock.method(performance, 'now', () => now);
  let probeCalls = 0;
  const probe = async () => {
    probeCalls++;
    return { start: procStart };
  };
  const connectTargets = [];
  let onConnect;
  const connected = new Promise(resolve => { onConnect = resolve; });
  const connectMock = t.mock.method(net, 'connect', opts => {
    connectTargets.push(opts?.path);
    onConnect?.();
    return Object.assign(new EventEmitter(), { destroy() {} });
  });
  syncBuiltinESMExports();
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    const listing = verifiedClaudeSessions({ registryDir, probe, budgetMs: 250.4 });
    await Promise.race([connected, listing]);
    assert.equal(connectTargets.length, 1);
    // Keep remainingMs(budget.signal) at +1.4ms > 0 when budget's 251ms timer fires.
    now += 249;
    const result = await listing;
    assert.deepEqual(result.sessions, []);
    assert.deepEqual(result.issues, [{ source: 'claude', reason: 'target_unverified' }]);
    assert.equal(
      result.details.target_unverified,
      'Some Claude inboxes were not checked within the diagnostic time budget. Availability is inconclusive.',
    );
    assert.equal(probeCalls, 1, 'early BRIDGE_DEADLINE abort must stop verifiedClaudeSessions before probing a second group');
    assert.equal(connectTargets.length, 1);
  } finally {
    clearTimeout(keepAlive);
    connectMock.mock.restore();
    syncBuiltinESMExports();
    nowMock.mock.restore();
  }
});
