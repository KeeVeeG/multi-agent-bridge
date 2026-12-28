import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { callerSessionId, canonicalClaudeSocket, resolveClaudeCaller, resolveClaudeSession, sendToClaude, verifiedClaudeSessions } from '../lib/providers/claude/sessions.mjs';
import { pinnedPowerShellPath } from '../lib/child-env.mjs';
import { CallDeadlineError, inquire, startCall } from '../lib/call-time.mjs';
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
