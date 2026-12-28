import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { callerSessionId, canonicalClaudeSocket, discoverClaudeSessions, resolveClaudeCaller, resolveClaudeSession } from '../lib/providers/claude/sessions.mjs';
import { getCodexHost, getCodexHosts, publishCodexHost } from '../lib/providers/codex/host.mjs';
import { codexProvider } from '../lib/providers/codex/index.mjs';
import { mockPipe, nativeFixture } from './native-helpers.mjs';

const windowsOnly = { skip: process.platform !== 'win32' && 'Native Claude Desktop process metadata is Windows-specific.' };
const processStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const staleStart = 'Thu Oct  8 02:03:05 2026';
const localEndpoint = name => process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : `/tmp/${name}.sock`;

async function callerFixture(t, entrypoint = 'claude-desktop') {
  const fixture = await nativeFixture(t);
  const registryDir = path.join(fixture.root, 'claude-registry');
  fs.mkdirSync(registryDir);
  const socketPath = localEndpoint(`cc-msg-${randomUUID().replaceAll('-', '')}`);
  const record = { pid: process.pid, sessionId: randomUUID(), entrypoint,
    procStart: processStart, pidDomain: process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : process.platform, messagingSocketPath: socketPath,
    cwd: fixture.cwd, name: 'Exact caller', version: '2.1.280', status: 'idle' };
  fs.writeFileSync(path.join(registryDir, `${record.pid}.json`), JSON.stringify(record));
  const hash = createHash('sha256').update(canonicalClaudeSocket(socketPath)).digest('hex');
  const keyPath = path.join(registryDir, `${record.pid}.${hash}.key`);
  const key = { peerToken: '1'.repeat(32), procStartFt: processStart, pidDomain: record.pidDomain };
  fs.writeFileSync(keyPath, JSON.stringify(key));
  const starts = new Map([[process.pid, processStart]]);
  const probe = async pid => starts.has(pid) ? { start: starts.get(pid) } : { missing: true };
  return { ...fixture, registryDir, record, socketPath, keyPath, key, starts, probe };
}

test('Claude caller matches the exact direct parent and validates its current process identity', windowsOnly, async t => {
  const setup = await callerFixture(t);
  const caller = await resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid });
  assert.equal(caller.sessionId, setup.record.sessionId);
  assert.equal(caller.pid, process.pid);
  assert.equal(caller.socketPath, canonicalClaudeSocket(setup.socketPath));
  assert.equal(caller.token, setup.key.peerToken);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: 2_147_483_647 }), /Cannot identify/);
  setup.key.procStartFt = '1';
  fs.writeFileSync(setup.keyPath, JSON.stringify(setup.key));
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid }), /key does not match/);
});

test('terminal Claude Code sessions are discoverable and addressable like Desktop sessions', windowsOnly, async t => {
  const setup = await callerFixture(t, 'cli');
  const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
  assert.deepEqual(sessions.map(session => [session.sessionId, session.entrypoint]), [[setup.record.sessionId, 'cli']]);
  const endpoint = await resolveClaudeSession(setup.record.sessionId, { registryDir: setup.registryDir, probe: setup.probe });
  assert.equal(endpoint.socketPath, canonicalClaudeSocket(setup.socketPath));
  assert.equal(endpoint.token, setup.key.peerToken);
});

test('a terminal Claude Code caller is identified by its direct parent', windowsOnly, async t => {
  const setup = await callerFixture(t, 'cli');
  const caller = await resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid, socketPath: setup.socketPath });
  assert.equal(caller.sessionId, setup.record.sessionId);
  assert.equal(caller.entrypoint, 'cli');
});

test('sessions from other Claude entrypoints are not addressable', windowsOnly, async t => {
  const setup = await callerFixture(t, 'unsupported-cli');
  assert.deepEqual(discoverClaudeSessions({ registryDir: setup.registryDir }), []);
  await assert.rejects(async () => resolveClaudeSession(setup.record.sessionId, { registryDir: setup.registryDir, probe: setup.probe }), /unavailable or has no live inbox/);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid }), /not registered as a supported Claude Code client/);
});

test('Claude own socket must match its direct parent and cannot spoof another caller', windowsOnly, async t => {
  const setup = await callerFixture(t);
  const caller = await resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid,
    socketPath: setup.socketPath.toLowerCase() });
  assert.equal(caller.sessionId, setup.record.sessionId);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: 2_147_483_647,
    socketPath: setup.socketPath }), /Cannot identify/);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid,
    socketPath: '\\\\.\\pipe\\not-this-session' }), /exported to this bridge does not match/);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid,
    socketPath: 'https://example.invalid' }), /invalid messaging socket/);
});

test('a different process claiming the same socket cannot change the direct parent identity', windowsOnly, async t => {
  const setup = await callerFixture(t);
  setup.starts.set(process.ppid, '133700000000000001');
  fs.writeFileSync(path.join(setup.registryDir, `${process.ppid}.json`), JSON.stringify({
    ...setup.record, pid: process.ppid, sessionId: randomUUID(), procStart: '1',
  }));
  const caller = await resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.pid, socketPath: setup.socketPath });
  assert.equal(caller.sessionId, setup.record.sessionId);
  assert.equal(caller.pid, process.pid);
  await assert.rejects(async () => resolveClaudeCaller({ registryDir: setup.registryDir, probe: setup.probe, parentPid: process.ppid,
    socketPath: setup.socketPath }), /does not match its running process/);
});

test('Codex host publication is atomic, survives publisher exit without an arbitrary expiry, and drops vanished endpoints', async t => {
  const setup = await nativeFixture(t);
  const live = await mockPipe(t);
  const vanished = await mockPipe(t);
  assert.equal(getCodexHost({ stateDir: setup.stateDir }), null);
  const first = publishCodexHost({ stateDir: setup.stateDir, pipePath: live.pipePath, threadId: 'known-context' });
  assert.deepEqual(getCodexHost({ stateDir: setup.stateDir }), first);
  const file = path.join(setup.stateDir, 'codex-host.json');
  const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
  previous.pid = 2_147_483_647;
  previous.publishedAt = 1;
  fs.writeFileSync(file, JSON.stringify(previous));
  assert.equal(getCodexHost({ stateDir: setup.stateDir }).threadId, 'known-context');
  publishCodexHost({ stateDir: setup.stateDir, pipePath: vanished.pipePath, threadId: 'vanished-context' });
  await vanished.close();
  const second = publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('codex-host-test-2'), threadId: 'new-context' });
  assert.deepEqual(getCodexHost({ stateDir: setup.stateDir }), second);
  assert.deepEqual(getCodexHosts({ stateDir: setup.stateDir }), [second, { ...first, pid: 2_147_483_647, publishedAt: 1 }]);
  assert.deepEqual(fs.readdirSync(setup.stateDir), ['codex-host.json']);
});

test('Codex host publication keeps a live pipe whose name Windows folds beyond ASCII', windowsOnly, async t => {
  const setup = await nativeFixture(t);
  const pipePath = `\\\\.\\pipe\\multi-agent-bridge-test-${randomUUID()}-Ä`;
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipePath, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  publishCodexHost({ stateDir: setup.stateDir, pipePath, threadId: 'unicode-context' });
  publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('codex-host-test-2'), threadId: 'new-context' });
  assert.deepEqual(getCodexHosts({ stateDir: setup.stateDir }).map(host => host.threadId), ['new-context', 'unicode-context']);
});

test('Codex host publication retries Windows sharing contention', windowsOnly, async t => {
  const setup = await nativeFixture(t);
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === path.join(setup.stateDir, 'codex-host.json') && attempts++ < 2) {
      throw Object.assign(new Error('Transient sharing violation'), { code: 'EPERM' });
    }
    return rename(source, destination);
  });
  const record = publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('codex-host-test'), threadId: 'known-context' });
  assert.equal(attempts, 3);
  assert.deepEqual(getCodexHost({ stateDir: setup.stateDir }), record);
});

test('Codex host reader retries a replacement between stat and open', async t => {
  const setup = await nativeFixture(t);
  const record = publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('codex-host-test'), threadId: 'known-context' });
  const registryFile = path.join(setup.stateDir, 'codex-host.json');
  const open = fs.openSync;
  let raced = false;
  t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (file === registryFile && !raced) {
      raced = true;
      throw Object.assign(new Error('Registry replaced'), { code: 'ENOENT' });
    }
    return open(file, flags, mode);
  });
  assert.deepEqual(getCodexHost({ stateDir: setup.stateDir }), record);
  assert.equal(raced, true);
});

test('Codex host rejects remote endpoints, invalid context, and malformed registry contents', async t => {
  const setup = await nativeFixture(t);
  const rejected = ['https://example.invalid', '\\\\remote\\pipe\\app', '\\\\.\\pipe\\trailing.'];
  if (process.platform === 'win32') rejected.push('/tmp/socket');
  else rejected.push('\\\\.\\pipe\\app', '/tmp/../app.sock', `/tmp/${'ж'.repeat(50)}.sock`);
  for (const pipePath of rejected) {
    assert.throws(() => publishCodexHost({ stateDir: setup.stateDir, pipePath, threadId: 'known' }), /named pipe/);
  }
  assert.throws(() => publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('app'), threadId: '' }), /context task ID/);
  const valid = publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('app'), threadId: 'known' });
  const file = path.join(setup.stateDir, 'codex-host.json');
  fs.writeFileSync(file, JSON.stringify({ ...valid, pipePath: '\\\\remote\\pipe\\app' }));
  assert.throws(() => getCodexHost({ stateDir: setup.stateDir }), /named pipe/);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => getCodexHost({ stateDir: setup.stateDir }), /Invalid Codex host registry JSON/);
  fs.writeFileSync(file, 'x'.repeat(20_000));
  assert.throws(() => getCodexHost({ stateDir: setup.stateDir }), /bounded regular file/);
});

test('Codex provider keeps filesystem diagnostics out of registry discovery failures', async t => {
  const { stateDir } = await nativeFixture(t);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === stateDir) throw Object.assign(new Error('private-registry-marker'), { code: 'EIO' });
    return lstat(file, ...args);
  });
  const config = { stateDir, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  const error = await codexProvider.list({}, {}, config).catch(reason => reason);
  assert.equal(error.message?.includes('private-registry-marker'), false);
  assert.equal(error.reason, 'state_unavailable');
});

test('Codex host returns only defined registry metadata', async t => {
  const setup = await nativeFixture(t);
  const valid = publishCodexHost({ stateDir: setup.stateDir, pipePath: localEndpoint('app'), threadId: 'known' });
  fs.writeFileSync(path.join(setup.stateDir, 'codex-host.json'), JSON.stringify({ ...valid, unrelated: 'ignore' }));
  assert.deepEqual(getCodexHost({ stateDir: setup.stateDir }), valid);
});

test('Claude socket canonicalization accepts normalized absolute Unix paths off Windows', { skip: process.platform === 'win32' }, () => {
  assert.equal(canonicalClaudeSocket('/tmp/cc-socks/123.sock'), '/tmp/cc-socks/123.sock');
  assert.equal(canonicalClaudeSocket('/tmp/cc-socks/../123.sock'), null);
  assert.equal(canonicalClaudeSocket('/tmp/cc-socks/'), null);
  assert.equal(canonicalClaudeSocket('relative/123.sock'), null);
  assert.equal(canonicalClaudeSocket(`/tmp/${'a'.repeat(120)}.sock`), null);
  assert.equal(canonicalClaudeSocket('/tmp/x\n.sock'), null);
});

test('macOS Claude inbox keys resolve only with the live UTC process token and local domain', { skip: process.platform !== 'darwin' }, async t => {
  const setup = await callerFixture(t);
  const record = { ...setup.record, entrypoint: 'claude-desktop', pidDomain: 'darwin', pid: process.pid };
  fs.writeFileSync(path.join(setup.registryDir, `${record.pid}.json`), JSON.stringify(record));
  const hash = createHash('sha256').update(canonicalClaudeSocket(record.messagingSocketPath)).digest('hex');
  const keyPath = path.join(setup.registryDir, `${record.pid}.${hash}.key`);
  fs.writeFileSync(keyPath, JSON.stringify({ peerToken: '2'.repeat(32), procStart: record.procStart, pidDomain: 'darwin' }));
  assert.equal((await resolveClaudeSession(record.sessionId, { registryDir: setup.registryDir, probe: setup.probe })).token, '2'.repeat(32));
  fs.writeFileSync(keyPath, JSON.stringify({ peerToken: '2'.repeat(32), procStart: 'other', pidDomain: 'darwin' }));
  await assert.rejects(async () => resolveClaudeSession(record.sessionId, { registryDir: setup.registryDir, probe: setup.probe }), /key does not match/);
  fs.writeFileSync(path.join(setup.registryDir, `${record.pid}.json`), JSON.stringify({ ...record, procStart: staleStart }));
  fs.writeFileSync(keyPath, JSON.stringify({ peerToken: '2'.repeat(32), procStart: staleStart, pidDomain: 'darwin' }));
  await assert.rejects(async () => resolveClaudeSession(record.sessionId, { registryDir: setup.registryDir, probe: setup.probe }), /does not match its running process/);
  fs.writeFileSync(path.join(setup.registryDir, `${record.pid}.json`), JSON.stringify({ ...record, pidDomain: 'linux' }));
  fs.writeFileSync(keyPath, JSON.stringify({ peerToken: '2'.repeat(32), procStart: record.procStart, pidDomain: 'linux' }));
  await assert.rejects(async () => resolveClaudeSession(record.sessionId, { registryDir: setup.registryDir, probe: setup.probe }), /registration for another computer/);
});

test('Codex host registry accepts an absolute Unix socket endpoint off Windows', { skip: process.platform === 'win32' }, async t => {
  const fixture = await nativeFixture(t);
  const stateDir = path.join(fixture.root, 'state');
  publishCodexHost({ stateDir, pipePath: '/tmp/codex-browser-use/abc.sock', threadId: 'thread-1' });
  assert.equal(getCodexHost({ stateDir }).pipePath, '/tmp/codex-browser-use/abc.sock');
  assert.throws(() => publishCodexHost({ stateDir, pipePath: '/tmp/../x.sock', threadId: 'thread-1' }), /named pipe or absolute Unix socket/);
  assert.throws(() => publishCodexHost({ stateDir, pipePath: 'relative.sock', threadId: 'thread-1' }), /named pipe or absolute Unix socket/);
});

test('C5-P1#2: Claude registry reader retries transient sharing violations, open/read sameFile races, and fresh-mtime truncated JSON, and fails fast on stale corrupt JSON', async t => {
  const setup = await callerFixture(t, 'cli');
  const recordFile = path.join(setup.registryDir, `${setup.record.pid}.json`);

  // 1. Transient sharing violation (EPERM on win32, EBUSY cross-platform) retries and recovers.
  {
    const transientCode = process.platform === 'win32' ? 'EPERM' : 'EBUSY';
    const origOpen = fs.openSync;
    let failedAttempts = 0;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordFile && failedAttempts < 2) {
        failedAttempts++;
        throw Object.assign(new Error('transient sharing violation'), { code: transientCode });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
      assert.equal(failedAttempts, 2);
      assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    } finally { mock.mock.restore(); }
  }

  // 2. Transient open-phase sameFile mismatch (concurrent rename between lstat and fstat) retries and recovers.
  {
    const origFstat = fs.fstatSync;
    let mismatched = false;
    const mock = t.mock.method(fs, 'fstatSync', (fd, ...rest) => {
      const stat = origFstat.call(fs, fd, ...rest);
      if (!mismatched) {
        mismatched = true;
        const badIno = typeof stat.ino === 'bigint' ? stat.ino + 9999n : stat.ino + 9999;
        return { ...stat, ino: badIno, isFile: () => true, isSymbolicLink: () => false };
      }
      return stat;
    });
    try {
      const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
      assert.equal(mismatched, true);
      assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    } finally { mock.mock.restore(); }
  }

  // 3. Transient read-phase sameFile mismatch (replaced between fstat and trailing lstat) retries and recovers.
  {
    const origLstat = fs.lstatSync;
    let fileLstats = 0;
    const mock = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      const stat = origLstat.call(fs, target, ...rest);
      if (target === recordFile && ++fileLstats === 2) {
        const badIno = typeof stat.ino === 'bigint' ? stat.ino + 7777n : stat.ino + 7777;
        return { ...stat, ino: badIno, isFile: () => true, isSymbolicLink: () => false };
      }
      return stat;
    });
    try {
      const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
      assert.ok(fileLstats >= 4);
      assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    } finally { mock.mock.restore(); }
  }

  // 4. Transient lstat -> open ENOENT race retries and recovers.
  {
    const origOpen = fs.openSync;
    let raced = false;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordFile && !raced) {
        raced = true;
        throw Object.assign(new Error('replaced mid-open'), { code: 'ENOENT' });
      }
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
      assert.equal(raced, true);
      assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    } finally { mock.mock.restore(); }
  }

  // 5. Fresh-mtime truncated JSON (reaches JSON.parse SyntaxError) retries and succeeds when the write completes.
  {
    const fullText = fs.readFileSync(recordFile, 'utf8');
    fs.writeFileSync(recordFile, '{"pid":');
    const origLstat = fs.lstatSync;
    let seenTruncated = 0;
    const mock = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      if (target === recordFile && seenTruncated === 3) {
        seenTruncated++;
        fs.writeFileSync(recordFile, fullText);
      } else if (target === recordFile) {
        seenTruncated++;
      }
      return origLstat.call(fs, target, ...rest);
    });
    try {
      const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
      assert.ok(seenTruncated >= 4, 'must have retried past the truncated JSON read');
      assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    } finally {
      mock.mock.restore();
      fs.writeFileSync(recordFile, fullText);
    }
  }

  // 6. Stale-mtime corrupt JSON fails immediately on attempt 1 without stalling.
  {
    const staleFile = path.join(setup.registryDir, `${process.pid + 9001}.json`);
    fs.writeFileSync(staleFile, '{broken');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(staleFile, oldTime, oldTime);
    let staleOpens = 0;
    const origOpen = fs.openSync;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === staleFile) staleOpens++;
      return origOpen.call(fs, file, ...rest);
    });
    try {
      const issues = [];
      discoverClaudeSessions({ registryDir: setup.registryDir, issues });
      assert.equal(staleOpens, 1, 'stale corrupt JSON must not retry');
      assert.ok(issues.some(i => i.reason === 'state_unavailable'));
    } finally {
      mock.mock.restore();
      fs.unlinkSync(staleFile);
    }
  }
});

test('C5-P1#2: resolveClaudeSession does not abort mid-scan on an unrelated EACCES sibling file, and throws access_denied only if no matching record was found', {
  skip: !['win32', 'darwin'].includes(process.platform) && 'Native Claude process identity supports Windows and macOS.',
}, async t => {
  const setup = await callerFixture(t, 'cli');
  // Choose a sibling PID that sorts BEFORE process.pid lexicographically so it is scanned first!
  const siblingPid = 1;
  const siblingFile = path.join(setup.registryDir, `${siblingPid}.json`);
  fs.writeFileSync(siblingFile, JSON.stringify({ ...setup.record, pid: siblingPid, sessionId: randomUUID() }));

  const origOpen = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === siblingFile) {
      throw Object.assign(new Error('permission denied on unrelated sibling'), { code: 'EACCES' });
    }
    return origOpen.call(fs, file, ...rest);
  });
  try {
    // 1. Target session is readable -> unrelated locked/elevated sibling MUST NOT block resolving it!
    const endpoint = await resolveClaudeSession(setup.record.sessionId, {
      registryDir: setup.registryDir,
      probe: setup.probe,
    });
    assert.equal(endpoint.sessionId, setup.record.sessionId);
    assert.equal(endpoint.pid, setup.record.pid);

    // 2. Unmatched sessionId with denied sibling present -> fails with access_denied!
    await assert.rejects(
      resolveClaudeSession(randomUUID(), { registryDir: setup.registryDir, probe: setup.probe }),
      error => error.reason === 'access_denied',
    );
  } finally { mock.mock.restore(); }
});

test('R2-C5#2: registryStatSnapshot uses bigint lstat and distinguishes 64-bit NTFS inodes and nanosecond timestamps', async t => {
  const setup = await callerFixture(t, 'cli');
  const recordFile = path.join(setup.registryDir, `${setup.record.pid}.json`);
  const fullText = fs.readFileSync(recordFile, 'utf8');
  fs.writeFileSync(recordFile, '{"pid":');

  const origLstat = fs.lstatSync;
  const origFstat = fs.fstatSync;
  const origOpen = fs.openSync;
  const seenBigintOptions = [];
  let attempt = 0;
  let restored = false;
  let trackedFd = -1;
  const baseIno = 9007199254740992n; // 2^53: baseIno and baseIno + 1n collide in IEEE-754 float64!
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

  const openMock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    const fd = origOpen.call(fs, file, ...rest);
    if (file === recordFile && !restored) trackedFd = fd;
    return fd;
  });
  const fstatMock = t.mock.method(fs, 'fstatSync', (fd, options, ...rest) => {
    const stat = origFstat.call(fs, fd, options, ...rest);
    if (!restored && fd === trackedFd && options?.bigint) {
      return synthStat(stat, attempt);
    }
    return stat;
  });
  // Per truncated attempt, lstatSync is called 3 times on recordFile: before, after, then registryStatSnapshot.
  let lstatInAttempt = 0;
  const lstatMock = t.mock.method(fs, 'lstatSync', (target, options, ...rest) => {
    const stat = origLstat.call(fs, target, options, ...rest);
    if (target === recordFile) {
      seenBigintOptions.push(Boolean(options?.bigint));
      if (!restored && options?.bigint) {
        lstatInAttempt++;
        const currentStep = attempt;
        if (lstatInAttempt === 3) {
          // 3rd lstat is registryStatSnapshot after JSON.parse fails; advance attempt for next loop.
          lstatInAttempt = 0;
          attempt++;
          if (attempt >= 4) {
            restored = true;
            fs.writeFileSync(recordFile, fullText);
          }
        }
        return synthStat(stat, currentStep);
      }
    }
    return stat;
  });
  try {
    const sessions = discoverClaudeSessions({ registryDir: setup.registryDir });
    assert.ok(attempt >= 4, 'must retry across multiple registryStatSnapshot calls');
    assert.ok(seenBigintOptions.length >= 12);
    assert.ok(seenBigintOptions.every(Boolean), 'all lstatSync calls on registry entries must pass { bigint: true }');
    assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
  } finally {
    lstatMock.mock.restore();
    fstatMock.mock.restore();
    openMock.mock.restore();
    fs.writeFileSync(recordFile, fullText);
  }
});

test('R2-C5#3 / R5-P2#3: callerSessionId bounds transient retries cleanly (0ms on ENOENT, <=60ms on EPERM/truncated), and nativeRecords shares one bounded retry budget across locked files', async t => {
  const setup = await callerFixture(t, 'cli');
  const recordFile = path.join(setup.registryDir, `${setup.record.pid}.json`);
  const transientCode = process.platform === 'win32' ? 'EPERM' : 'EBUSY';

  // 1a. Missing registration returns null immediately with zero Atomics.wait.
  {
    const waits = t.mock.method(Atomics, 'wait', () => assert.fail('callerSessionId must not wait on ENOENT'));
    try {
      const id = callerSessionId({ registryDir: setup.registryDir, parentPid: 999_999 });
      assert.equal(id, null);
      assert.equal(waits.mock.callCount(), 0);
    } finally { waits.mock.restore(); }
  }

  // 1b. Transient sharing violation and fresh truncated JSON stay strictly bounded within the short 60ms budget (never blocking for 600ms).
  {
    let opens = 0;
    const origOpen = fs.openSync;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordFile) {
        opens++;
        throw Object.assign(new Error('locked parent registration'), { code: transientCode });
      }
      return origOpen.call(fs, file, ...rest);
    });
    const started = performance.now();
    try {
      const id = callerSessionId({ registryDir: setup.registryDir, parentPid: setup.record.pid });
      assert.equal(id, null);
      assert.ok(opens >= 2, 'callerSessionId should retry brief transient Windows sharing errors');
      assert.ok(performance.now() - started < 300, 'callerSessionId retry budget must remain strictly bounded well below 600ms');
    } finally { mock.mock.restore(); }
  }
  {
    const fullText = fs.readFileSync(recordFile, 'utf8');
    fs.writeFileSync(recordFile, '{"pid":');
    let opens = 0;
    const origOpen = fs.openSync;
    const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === recordFile) opens++;
      return origOpen.call(fs, file, ...rest);
    });
    const started = performance.now();
    try {
      const id = callerSessionId({ registryDir: setup.registryDir, parentPid: setup.record.pid });
      assert.equal(id, null);
      assert.ok(opens >= 2, 'callerSessionId should briefly retry fresh truncated JSON rewrites');
      assert.ok(performance.now() - started < 300, 'callerSessionId truncated-JSON retry budget must remain strictly bounded');
    } finally {
      mock.mock.restore();
      fs.writeFileSync(recordFile, fullText);
    }
  }
  // 2. nativeRecords scanning 6 permanently locked files shares ONE ~600ms retry budget instead of 6 * 600ms = 3600ms!
  const lockedFiles = new Map();
  for (let i = 1; i <= 6; i++) {
    const pid = 900_000 + i;
    const f = path.join(setup.registryDir, `${pid}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...setup.record, pid, sessionId: randomUUID() }));
    lockedFiles.set(f, 0);
  }
  const origOpen = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (lockedFiles.has(file)) {
      lockedFiles.set(file, lockedFiles.get(file) + 1);
      throw Object.assign(new Error('permanently locked sibling'), { code: transientCode });
    }
    return origOpen.call(fs, file, ...rest);
  });
  try {
    const started = performance.now();
    const issues = [];
    const sessions = discoverClaudeSessions({ registryDir: setup.registryDir, issues });
    const elapsed = performance.now() - started;
    assert.deepEqual(sessions.map(s => s.sessionId), [setup.record.sessionId]);
    assert.ok(issues.some(i => i.reason === 'state_unavailable'));
    // Must stay bounded near one 600ms budget (never 6 * 600ms = 3600ms!).
    assert.ok(elapsed < 1800, `nativeRecords must share one bounded retry budget across locked files, took ${elapsed}ms`);
    const counts = [...lockedFiles.values()];
    const singleAttemptFiles = counts.filter(c => c === 1).length;
    assert.ok(singleAttemptFiles >= 4, `subsequent locked files must stop retrying once scan budget is spent; counts=${JSON.stringify(counts)}`);
  } finally {
    mock.mock.restore();
    for (const f of lockedFiles.keys()) fs.unlinkSync(f);
  }
});
