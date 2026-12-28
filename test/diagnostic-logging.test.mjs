import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_MAX_SEGMENT_BYTES,
  MAX_LINE_BYTES,
  MAX_READ_SEGMENT_BYTES,
  annotateDiag,
  classifyStderr,
  currentTraceId,
  diagEvent,
  diagSpan,
  diagnosticStorageSummary,
  hashRef,
  parseLogConfig,
  readDiagnosticEvents,
  readRecentDoctorDiagnostics,
  resetDiagnosticsCache,
  runWithDiagContext,
  sanitizeEvent,
} from '../lib/diagnostics.mjs';
import { failure } from '../lib/outcome.mjs';
import { formatBytes, parseDiagnosticsArgs, parseDurationMs, runDiagnosticsCli } from '../scripts/diagnostics.mjs';

test('diagnostics CLI rejects invalid arguments without echoing private input', () => {
  const marker = 'private-input-sample';
  for (const flag of ['--tail', '--trace', '--app', '--op', '--since', '--unknown']) {
    let message = '';
    const code = runDiagnosticsCli({
      argv: [`${flag}=${marker}`],
      stderr: { write: text => { message += text; } },
      stdout: { write: () => assert.fail('invalid arguments cannot produce output') },
    });
    assert.equal(code, 1);
    assert.ok(message.includes(flag === '--unknown' ? 'Unknown option' : flag));
    assert.equal(message.includes(marker), false);
  }
});

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const diagnosticsLibUrl = pathToFileURL(path.join(repoRoot, 'lib', 'diagnostics.mjs')).href;
const diagnosticsCliPath = path.join(repoRoot, 'scripts', 'diagnostics.mjs');

function makeTempDir(t, prefix = 'bridge-diag-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    resetDiagnosticsCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeMemoryStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
  };
}

// ---------------------------------------------------------------------------
// 1. Log Level Config, Unsafe NODE_DEBUG Gate & EPIPE-Safe Stderr
// ---------------------------------------------------------------------------

test('parseLogConfig parses valid values and defaults invalid or absent values to warn without stderr', () => {
  assert.deepEqual(parseLogConfig({}), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: '' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: '   ' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'verbose' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'info,stdout' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'debug,stderr,extra' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'debug, stderr' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig(null), { level: 'warn', stderr: false });

  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'off' }), { level: 'off', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'off,stderr' }), { level: 'off', stderr: true });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'ERROR' }), { level: 'error', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: '  Warn  ' }), { level: 'warn', stderr: false });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: 'info,stderr' }), { level: 'info', stderr: true });
  assert.deepEqual(parseLogConfig({ MULTI_AGENT_BRIDGE_LOG: '  DeBuG,STDERR  ' }), { level: 'debug', stderr: true });
});

test('refuses all file and stderr writes when NODE_DEBUG or NODE_DEBUG_NATIVE is unsafe', async t => {
  const stateDir = makeTempDir(t);
  const stderr = makeMemoryStream();

  // Synthetic NODE_DEBUG_NATIVE in env
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false, reason: 'internal_error' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug,stderr', NODE_DEBUG_NATIVE: 'tls' }, stderr: stderr.stream },
  );
  // Synthetic NODE_DEBUG in env
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false, reason: 'internal_error' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug,stderr', NODE_DEBUG: 'http' }, stderr: stderr.stream },
  );

  assert.equal(stderr.text(), '');
  assert.equal(fs.existsSync(path.join(stateDir, 'diagnostics')), false);

  // Real subprocess with NODE_DEBUG=child_process active in Node runtime
  const script = `
    import { diagEvent } from ${JSON.stringify(diagnosticsLibUrl)};
    diagEvent({ comp: 'mcp', lvl: 'error', op: 'send', ok: false }, { stateDir: process.env.TEST_STATE_DIR });
  `;
  const { stderr: childStderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      TEST_STATE_DIR: stateDir,
      MULTI_AGENT_BRIDGE_LOG: 'debug,stderr',
      NODE_DEBUG: 'child_process',
    },
  });
  assert.equal(fs.existsSync(path.join(stateDir, 'diagnostics')), false);
  // Node's own debuglog may write to stderr, but our JSON diagnostic event must NOT be written.
  assert.doesNotMatch(childStderr, /"comp":"mcp"/);
});

test('stderr mirroring skips a blocked stream and resumes after drain', async t => {
  const stateDir = makeTempDir(t);
  let release;
  const stderr = new Writable({ highWaterMark: 1, write(_chunk, _enc, done) { release = done; } });
  const emit = () => diagEvent({ comp: 'mcp', lvl: 'warn', op: 'send', ok: false },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn,stderr' }, stderr });
  emit();
  const first = stderr.writableLength;
  assert.ok(first > 0);
  for (let i = 0; i < 10; i++) emit();
  assert.equal(stderr.writableLength, first);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stderr.writableLength, 0);
  emit();
  assert.ok(stderr.writableLength > 0);
  release();
  stderr.end();
});

test('stderr mirroring is opt-in only and survives async EPIPE and sync write errors without throwing', async t => {
  const stateDir = makeTempDir(t);

  // Without ,stderr: nothing goes to stderr even at debug level
  const quietStderr = makeMemoryStream();
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, stderr: quietStderr.stream },
  );
  assert.equal(quietStderr.text(), '');

  // With ,stderr: event is mirrored as JSONL
  const activeStderr = makeMemoryStream();
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false, reason: 'deadline' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'warn,stderr' }, stderr: activeStderr.stream },
  );
  const parsed = JSON.parse(activeStderr.text().trim());
  assert.equal(parsed.comp, 'mcp');
  assert.equal(parsed.reason, 'deadline');

  // Async EPIPE emitted on process.nextTick AFTER write callback (mirrors real Node pipe EPIPE behavior)
  const epipeStream = new Writable({
    write(_chunk, _enc, cb) {
      cb();
      process.nextTick(() => {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        epipeStream.emit('error', err);
      });
    },
  });
  assert.doesNotThrow(() => {
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'error,stderr' }, stderr: epipeStream },
    );
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(epipeStream.listenerCount('error'), 0, 'error listener should detach cleanly after setImmediate');

  // Synchronous throw from stderr.write
  const throwingStream = new Writable({ write(_c, _e, cb) { cb(); } });
  throwingStream.write = () => { throw Object.assign(new Error('EPIPE sync'), { code: 'EPIPE' }); };
  assert.doesNotThrow(() => {
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'error,stderr' }, stderr: throwingStream },
    );
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(throwingStream.listenerCount('error'), 0);
});

// ---------------------------------------------------------------------------
// 2. Allowlist Sanitizer, hashRef & classifyStderr
// ---------------------------------------------------------------------------

test('sanitizeEvent strictly enforces allowlist, drops all secrets/unknown keys, validates bounds, and caps lines <= 1024 bytes', () => {
  const validTrace = '0123456789abcdef';
  const validRef = 'abcdef012345';
  const ts = '2026-12-11T17:45:29.123Z';

  const clean = sanitizeEvent({
    v: 99,
    ts,
    pid: 4242,
    comp: 'service',
    lvl: 'warn',
    trace: validTrace,
    op: 'send',
    phase: 'probe_target_1',
    app: 'codex',
    from: 'claude',
    client: 'claude-code',
    transport: 'daemon',
    ok: false,
    ms: 1234,
    budget_ms: 5000,
    attempt: 2,
    reason: 'target_unavailable',
    delivered: false,
    retry: 'after_fix',
    detail: 'daemon_pipe_missing',
    err_code: 'ECONNREFUSED',
    http_status: 503,
    rpc_code: -32000,
    exit_code: -1,
    signal: 'SIGTERM',
    killed: true,
    wrote: false,
    cli_kind: 'codex',
    host_pid: 9876,
    stdout_bytes: 0,
    stderr_bytes: 512,
    stderr_class: 'auth',
    target_ref: validRef,
    msg_ref: validRef,
    counts: {
      returned: 3,
      scanned: 10,
      skipped: 1,
      cache_hit: true,
      coalesced: false,
      partial: true,
      secret_count: 999,
      bad_type: 'secret',
      returned_extra: -1,
    },
    // Forbidden secret/unknown keys that MUST be dropped:
    message: 'TOP SECRET MESSAGE BODY',
    cwd: 'C:\\Users\\alice\\private-project',
    token: 'csrf-secret-token',
    password: 'opencode-password',
    stderr: 'raw stderr with /home/alice/.ssh/id_rsa',
    threadId: 'thread-secret-123',
    host_id: 'ssh:corp-prod-host',
    extra: { nested: 'value' },
  });

  assert.equal(clean.v, 1);
  assert.equal(clean.ts, ts);
  assert.equal(clean.pid, 4242);
  assert.equal(clean.comp, 'service');
  assert.equal(clean.lvl, 'warn');
  assert.equal(clean.trace, validTrace);
  assert.equal(clean.op, 'send');
  assert.equal(clean.phase, 'probe_target_1');
  assert.equal(clean.app, 'codex');
  assert.equal(clean.from, 'claude');
  assert.equal(clean.client, 'claude-code');
  assert.equal(clean.transport, 'daemon');
  assert.equal(clean.ok, false);
  assert.equal(clean.ms, 1234);
  assert.equal(clean.budget_ms, 5000);
  assert.equal(clean.attempt, 2);
  assert.equal(clean.reason, 'target_unavailable');
  assert.equal(clean.delivered, false);
  assert.equal(clean.retry, 'after_fix');
  assert.equal(clean.detail, 'daemon_pipe_missing');
  assert.equal(clean.err_code, 'ECONNREFUSED');
  assert.equal(clean.http_status, 503);
  assert.equal(clean.rpc_code, -32000);
  assert.equal(clean.exit_code, -1);
  assert.equal(clean.signal, 'SIGTERM');
  assert.equal(clean.killed, true);
  assert.equal(clean.wrote, false);
  assert.equal(clean.cli_kind, 'codex');
  assert.equal(clean.host_pid, 9876);
  assert.equal(clean.stdout_bytes, 0);
  assert.equal(clean.stderr_bytes, 512);
  assert.equal(clean.stderr_class, 'auth');
  assert.equal(clean.target_ref, validRef);
  assert.equal(clean.msg_ref, validRef);
  assert.deepEqual(clean.counts, {
    returned: 3,
    scanned: 10,
    skipped: 1,
    cache_hit: true,
    coalesced: false,
    partial: true,
  });

  const serialized = JSON.stringify(clean);
  assert.doesNotMatch(serialized, /SECRET|alice|csrf|opencode-password|id_rsa|thread-secret|corp-prod|secret_count|extra/);
  assert.ok(Buffer.byteLength(`${serialized}\n`, 'utf8') <= MAX_LINE_BYTES);

  // Invalid values for every validated field are dropped cleanly
  const bad = sanitizeEvent({
    ts: '2026-02-31T00:00:00Z', // impossible date
    pid: -10,
    comp: 'unknown_comp',
    lvl: 'fatal',
    trace: 'ABCDEF0123456789', // uppercase rejected
    op: 'drop_table',
    phase: 'Has Spaces',
    app: 'slack',
    from: 'teams',
    client: 'evil-client',
    transport: 'carrier_pigeon',
    ok: 'yes',
    ms: 3_600_001,
    budget_ms: -1,
    attempt: 11,
    reason: 'toString', // prototype property must not pass Object.hasOwn(REASONS, ...)
    delivered: 'maybe',
    retry: 'forever',
    detail: 'C:\\Users\\alice',
    err_code: 'lowercase_err',
    http_status: 600,
    rpc_code: 100000,
    exit_code: 2147483648,
    signal: 'TERM',
    killed: 1,
    wrote: 'true',
    cli_kind: 'bash',
    host_pid: 0,
    stdout_bytes: -5,
    stderr_bytes: 1.5,
    stderr_class: 'raw_text',
    target_ref: 'short',
    msg_ref: 'ZZZZZZZZZZZZ',
    counts: { returned: -1, cache_hit: 'true', unknown: 5 },
  });
  assert.equal(bad.v, 1);
  assert.notEqual(bad.ts, '2026-02-31T00:00:00Z');
  assert.deepEqual(Object.keys(bad).sort(), ['ts', 'v']);

  // Non-objects return null
  assert.equal(sanitizeEvent(null), null);
  assert.equal(sanitizeEvent([]), null);
  assert.equal(sanitizeEvent('string'), null);

  // Unknown keys with throwing getters are never accessed; throwing allowed getter fails safe
  const withSecretGetter = { comp: 'mcp', lvl: 'warn', counts: { returned: 2 } };
  Object.defineProperty(withSecretGetter, 'secret', {
    enumerable: true,
    get() { throw new Error('must not touch unknown key'); },
  });
  Object.defineProperty(withSecretGetter.counts, 'secret_count', {
    enumerable: true,
    get() { throw new Error('must not touch unknown counts key'); },
  });
  const getterSafe = sanitizeEvent(withSecretGetter);
  assert.equal(getterSafe.comp, 'mcp');
  assert.deepEqual(getterSafe.counts, { returned: 2 });

  const throwingAllowed = {};
  Object.defineProperty(throwingAllowed, 'comp', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.equal(sanitizeEvent(throwingAllowed), null);

  // Null-prototype object and __proto__ injection are handled cleanly
  const nullProto = Object.assign(Object.create(null), { comp: 'store', lvl: 'info', ok: true, __proto__: { polluted: true } });
  const cleanNullProto = sanitizeEvent(nullProto);
  assert.equal(cleanNullProto.comp, 'store');
  assert.equal(cleanNullProto.polluted, undefined);

  // Over-1024-byte event with all max-length fields + all 17 counts keys is trimmed to <= 1024 bytes
  const maxed = sanitizeEvent({
    v: 1,
    ts: '2026-12-11T17:45:29.123456Z',
    pid: 9007199254740991,
    comp: 'antigravity',
    lvl: 'error',
    trace: '0123456789abcdef',
    op: 'panel_retry_notice',
    phase: 'a' + 'b'.repeat(31),
    app: 'antigravity',
    from: 'antigravity',
    client: 'claude-desktop-3p',
    transport: 'claude_mod',
    ok: false,
    ms: 3_600_000,
    budget_ms: 3_600_000,
    attempt: 10,
    reason: 'identity_check_unavailable',
    delivered: 'unknown',
    retry: 'after_fix',
    detail: 'a' + 'd'.repeat(47),
    err_code: 'E' + 'X'.repeat(39),
    http_status: 599,
    rpc_code: -99999,
    exit_code: -2147483648,
    signal: 'SIG' + 'A'.repeat(12),
    killed: true,
    wrote: true,
    cli_kind: 'powershell',
    host_pid: 9007199254740991,
    stdout_bytes: 9007199254740991,
    stderr_bytes: 9007199254740991,
    stderr_class: 'pre_delivery_reject',
    target_ref: '0123456789ab',
    msg_ref: 'fedcba987654',
    counts: {
      returned: 9007199254740991,
      scanned: 9007199254740991,
      skipped: 9007199254740991,
      hosts: 9007199254740991,
      groups: 9007199254740991,
      live: 9007199254740991,
      gone: 9007199254740991,
      stalled: 9007199254740991,
      unchecked: 9007199254740991,
      incompatible: 9007199254740991,
      waiters: 9007199254740991,
      warnings: 9007199254740991,
      issues: 9007199254740991,
      consecutive_failures: 9007199254740991,
      cache_hit: true,
      coalesced: true,
      partial: true,
    },
  });
  assert.ok(maxed !== null);
  assert.ok(Buffer.byteLength(`${JSON.stringify(maxed)}\n`, 'utf8') <= MAX_LINE_BYTES);
  assert.ok(!maxed.counts || Object.keys(maxed.counts).length < 17, 'counts should be trimmed to satisfy 1024-byte cap');
});

test('hashRef and classifyStderr uphold privacy invariants', () => {
  const expected = createHash('sha256').update('target:thread-abc').digest('hex').slice(0, 12);
  assert.equal(hashRef('target', 'thread-abc'), expected);
  assert.match(expected, /^[0-9a-f]{12}$/);
  assert.notEqual(hashRef('target', 'thread-abc'), hashRef('msg', 'thread-abc'));
  assert.equal(hashRef('target', ''), undefined);
  assert.equal(hashRef('target', '   '), undefined);
  assert.equal(hashRef('', 'thread-abc'), undefined);
  assert.equal(hashRef('target', null), undefined);
  assert.equal(hashRef('target', 123), undefined);

  assert.equal(classifyStderr(''), 'empty');
  assert.equal(classifyStderr('   \r\n '), 'empty');
  assert.equal(classifyStderr(null), 'empty');
  assert.equal(classifyStderr(undefined), 'empty');
  assert.equal(classifyStderr(Buffer.from('   ')), 'empty');
  assert.equal(classifyStderr('Host key verification failed.\r\n'), 'host_key');
  assert.equal(classifyStderr('REMOTE HOST IDENTIFICATION HAS CHANGED!'), 'host_key');
  assert.equal(classifyStderr('bash: codex: command not found'), 'missing_bin');
  assert.equal(classifyStderr("'agy' is not recognized as an internal or external command"), 'missing_bin');
  assert.equal(classifyStderr('Permission denied (publickey).'), 'auth');
  assert.equal(classifyStderr('Error: unauthenticated request to /rpc'), 'auth');
  assert.equal(classifyStderr('ssh: connect to host example port 22: Operation timed out'), 'timeout');
  assert.equal(classifyStderr('Error: conversation 12345 not found'), 'not_found');
  assert.equal(classifyStderr('Error: ANTIGRAVITY_LS_ADDRESS not set\nUsage: agy send-message'), 'pre_delivery_reject');
  assert.equal(classifyStderr('Error: unknown flag --bogus'), 'pre_delivery_reject');
  const weird = 'Unhandled crash in /Users/alice/secret/path with token=abc123';
  assert.equal(classifyStderr(weird), 'other');
  assert.equal(classifyStderr(Buffer.from(weird)), 'other');
});

// ---------------------------------------------------------------------------
// 3. Storage, Security, Symlink Guards, Rollover, Retention & Circuit Breaker
// ---------------------------------------------------------------------------

test('never creates missing stateDir on write, flight recorder, read, summary, or CLI', async t => {
  const root = makeTempDir(t);
  const missingStateDir = path.join(root, 'does-not-exist');

  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false },
    { stateDir: missingStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' } },
  );
  await assert.rejects(
    runWithDiagContext(
      { stateDir: missingStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'send' },
      async () => { throw failure('boom', 'target_unavailable'); },
    ),
    { reason: 'target_unavailable' },
  );
  assert.deepEqual(readDiagnosticEvents({ stateDir: missingStateDir }), []);
  assert.deepEqual(readRecentDoctorDiagnostics({ stateDir: missingStateDir }), []);
  assert.deepEqual(diagnosticStorageSummary({ stateDir: missingStateDir }), {
    exists: false,
    segmentCount: 0,
    totalBytes: 0,
    segments: [],
  });

  const out = makeMemoryStream();
  const err = makeMemoryStream();
  const code = runDiagnosticsCli({
    argv: ['--state-dir', missingStateDir],
    env: {},
    stdout: out.stream,
    stderr: err.stream,
  });
  assert.equal(code, 0);
  assert.match(out.text(), /Segments: 0 \(0 B\)/);
  assert.equal(fs.existsSync(missingStateDir), false, 'missing stateDir must remain missing');
});

test('rejects symlink/junction diagnostics directory and symlink segment files without writing or reading target', t => {
  const root = makeTempDir(t);
  const stateDir = path.join(root, 'state');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(outsideDir);

  // Create symlink/junction at <stateDir>/diagnostics -> outsideDir
  const diagPath = path.join(stateDir, 'diagnostics');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideDir, diagPath, linkType);

  // Put a decoy valid segment inside outsideDir to ensure reader ALSO refuses the symlinked dir
  const decoyLine = `${JSON.stringify({ v: 1, ts: new Date().toISOString(), pid: 1, comp: 'mcp', lvl: 'error', op: 'send' })}\n`;
  fs.writeFileSync(path.join(outsideDir, 'bridge-20261211-00.jsonl'), decoyLine);

  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' } },
  );
  assert.equal(fs.readdirSync(outsideDir).length, 1, 'writer must not create or append through symlinked diagnostics dir');
  assert.equal(fs.readFileSync(path.join(outsideDir, 'bridge-20261211-00.jsonl'), 'utf8'), decoyLine);
  assert.deepEqual(readDiagnosticEvents({ stateDir }), [], 'reader must not read through symlinked diagnostics dir');
  assert.equal(diagnosticStorageSummary({ stateDir }).exists, false);

  // Also test regular file at <stateDir>/diagnostics
  const stateDir2 = path.join(root, 'state2');
  fs.mkdirSync(stateDir2);
  fs.writeFileSync(path.join(stateDir2, 'diagnostics'), 'not a dir');
  assert.doesNotThrow(() => {
    diagEvent({ comp: 'mcp', lvl: 'error' }, { stateDir: stateDir2, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' } });
  });
  assert.deepEqual(readDiagnosticEvents({ stateDir: stateDir2 }), []);

  // Test file symlink inside real diagnostics dir (when OS permits unprivileged file symlinks)
  const stateDir3 = path.join(root, 'state3');
  const diagDir3 = path.join(stateDir3, 'diagnostics');
  const victim = path.join(root, 'victim.txt');
  fs.mkdirSync(diagDir3, { recursive: true });
  fs.writeFileSync(victim, decoyLine);
  const fixedNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  const segLink = path.join(diagDir3, 'bridge-20261211-00.jsonl');
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(victim, segLink, 'file');
    createdFileSymlink = true;
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
  }
  if (createdFileSymlink) {
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send' },
      { stateDir: stateDir3, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => fixedNow },
    );
    assert.equal(fs.readFileSync(victim, 'utf8'), decoyLine, 'writer must never follow file symlink');
    assert.deepEqual(readDiagnosticEvents({ stateDir: stateDir3, now: fixedNow }), [], 'reader must never follow file symlink');
  }
});

test('diagnostic segments cannot read or append through another hard link, even on a cache hit', t => {
  const stateDir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 11, 12);
  const opts = { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => now };
  const event = { comp: 'service', lvl: 'error', op: 'send' };
  diagEvent(event, opts);
  const segment = path.join(stateDir, 'diagnostics', 'bridge-20261211-00.jsonl');
  const other = path.join(stateDir, 'unrelated');
  fs.linkSync(segment, other);
  const bytes = fs.statSync(other).size;
  diagEvent(event, opts);
  assert.equal(fs.statSync(other).size, bytes);
  assert.deepEqual(readDiagnosticEvents({ stateDir }), []);
  assert.deepEqual(readRecentDoctorDiagnostics({ stateDir, now }), []);
  assert.equal(diagnosticStorageSummary({ stateDir }).segmentCount, 0);
});

test('diagnostic tail reads only the segments needed for matched events, in append order', t => {
  const stateDir = makeTempDir(t);
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { mode: 0o700 });
  for (const index of [0, 1, 2, 3]) {
    const line = JSON.stringify({ v: 1, ts: '2026-12-11T12:00:00Z', lvl: index === 2 ? 'info' : 'error', ms: index });
    fs.writeFileSync(path.join(diagDir, 'bridge-20261211-0' + index + '.jsonl'), line + '\n', { mode: 0o600 });
  }
  const open = t.mock.method(fs, 'openSync');
  assert.deepEqual(readDiagnosticEvents({ stateDir, errorsOnly: true, limit: 2 }).map(ev => ev.ms), [1, 3]);
  assert.equal(open.mock.calls.filter(({ arguments: [file] }) => String(file).endsWith('.jsonl')).length, 3);
});

test('POSIX mode checks create 0700 dir / 0600 segments and refuse group/world-accessible diagnostics dir', {
  skip: process.platform === 'win32' && 'POSIX mode bits are not enforced on Windows NTFS.',
}, t => {
  const stateDir = makeTempDir(t);
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' } },
  );
  const diagDir = path.join(stateDir, 'diagnostics');
  assert.equal(fs.lstatSync(diagDir).mode & 0o077, 0);
  const files = fs.readdirSync(diagDir);
  assert.equal(files.length, 1);
  assert.equal(fs.lstatSync(path.join(diagDir, files[0])).mode & 0o077, 0);

  fs.chmodSync(diagDir, 0o755);
  resetDiagnosticsCache();
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'shutdown' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' } },
  );
  assert.deepEqual(readDiagnosticEvents({ stateDir }), []);
});

test('rollover enforces maxSegmentBytes, keeps at most maxSegments, prunes >14d segments, and trips index 99 circuit breaker', t => {
  const stateDir = makeTempDir(t);
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { mode: 0o700 });

  const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0); // 2026-12-20
  // Seed a 15-day-old segment (should be pruned) and a 13-day-old segment (should be kept until maxSegments evicts it)
  fs.writeFileSync(
    path.join(diagDir, 'bridge-20261205-00.jsonl'),
    `${JSON.stringify({ v: 1, ts: '2026-12-05T12:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'warn', op: 'startup' })}\n`,
  );
  fs.writeFileSync(
    path.join(diagDir, 'bridge-20261207-00.jsonl'),
    `${JSON.stringify({ v: 1, ts: '2026-12-07T12:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'warn', op: 'startup' })}\n`,
  );

  // First write triggers retention pruning of >14d file while keeping 13d file
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', ok: false, reason: 'deadline', detail: 'seed_event' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, maxSegmentBytes: 400, maxSegments: 4, now: () => baseNow },
  );
  let files = fs.readdirSync(diagDir).sort();
  assert.ok(!files.includes('bridge-20261205-00.jsonl'), '15-day-old segment must be pruned');
  assert.ok(files.includes('bridge-20261207-00.jsonl'), '13-day-old segment must be retained');
  assert.ok(files.includes('bridge-20261220-00.jsonl'));

  // Write enough events to roll over across >= 6 segments with maxSegmentBytes=350, maxSegments=4
  for (let i = 0; i < 20; i++) {
    diagEvent(
      {
        comp: 'service',
        lvl: 'error',
        op: 'send',
        ok: false,
        reason: 'target_unavailable',
        detail: `rollover_item_${i}`,
        ms: i * 10,
      },
      {
        stateDir,
        env: { MULTI_AGENT_BRIDGE_LOG: 'debug' },
        maxSegmentBytes: 350,
        maxSegments: 4,
        now: () => baseNow + i * 1000,
      },
    );
  }

  files = fs.readdirSync(diagDir).sort();
  assert.ok(files.length <= 4, `expected at most 4 segments, got ${files.length}: ${files.join(', ')}`);
  assert.equal(fs.existsSync(path.join(stateDir, 'state.lock')), false, 'must never acquire state.lock');

  // External deletion of cached active segment must not resurrect stale files
  const newest = files.at(-1);
  fs.unlinkSync(path.join(diagDir, newest));
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'shutdown', detail: 'after_external_unlink' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, maxSegmentBytes: 350, maxSegments: 4, now: () => baseNow + 30_000 },
  );
  const afterUnlink = readDiagnosticEvents({ stateDir, limit: 100 });
  assert.ok(afterUnlink.some(ev => ev.detail === 'after_external_unlink'));

  // Circuit breaker at index 99 for a UTC day
  const cbStateDir = makeTempDir(t);
  const cbDiagDir = path.join(cbStateDir, 'diagnostics');
  fs.mkdirSync(cbDiagDir, { mode: 0o700 });
  const day99File = path.join(cbDiagDir, 'bridge-20261220-99.jsonl');
  const filler = `${JSON.stringify({ v: 1, ts: '2026-12-20T12:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'error', op: 'send' })}\n`.repeat(5);
  fs.writeFileSync(day99File, filler);

  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', detail: 'should_trip_circuit_breaker' },
    { stateDir: cbStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, maxSegmentBytes: 300, maxSegments: 4, now: () => baseNow },
  );
  const cbFilesSameDay = fs.readdirSync(cbDiagDir).sort();
  assert.deepEqual(cbFilesSameDay, ['bridge-20261220-99.jsonl']);
  assert.equal(fs.readFileSync(day99File, 'utf8'), filler, 'must not append past index 99 once full');

  // Next UTC day resets index cleanly to 00
  const nextDayNow = baseNow + 86_400_000;
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'send', detail: 'next_day_resumed' },
    { stateDir: cbStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, maxSegmentBytes: 300, maxSegments: 4, now: () => nextDayNow },
  );
  const cbFilesNextDay = fs.readdirSync(cbDiagDir).sort();
  assert.ok(cbFilesNextDay.includes('bridge-20261221-00.jsonl'));
  const nextDayEvents = readDiagnosticEvents({ stateDir: cbStateDir, limit: 20 });
  assert.ok(nextDayEvents.some(ev => ev.detail === 'next_day_resumed'));
});

// ---------------------------------------------------------------------------
// 4. AsyncLocalStorage Flight Recorder
// ---------------------------------------------------------------------------

test('flight recorder performs 0 disk writes for fast healthy calls at warn level and flushes buffered spans on error or slowness', async t => {
  const stateDir = makeTempDir(t);
  let mono = 1000;
  const monoNow = () => mono;

  assert.equal(currentTraceId(), undefined);

  // Fast healthy call at default warn level -> 0 disk writes
  const okResult = await runWithDiagContext(
    { stateDir, env: {}, comp: 'service', op: 'send', app: 'codex', from: 'claude', monoNow },
    async () => {
      const trace = currentTraceId();
      assert.match(trace, /^[0-9a-f]{16}$/);
      await diagSpan({ phase: 'resolve_caller' }, span => {
        mono += 10;
        span.annotate({ detail: 'caller_ok' });
      });
      await diagSpan({ phase: 'submit_send' }, span => {
        mono += 25;
        span.annotate({ wrote: true, transport: 'daemon' });
      });
      return 'sent';
    },
  );
  assert.equal(okResult, 'sent');
  assert.equal(currentTraceId(), undefined);
  assert.equal(fs.existsSync(path.join(stateDir, 'diagnostics')), false, 'fast healthy call at warn level must do 0 disk writes');

  // Failing span inside call -> flushes buffered prior spans + failing span + outer finish, rethrows original error untouched
  const originalErr = failure('Target gone', 'target_unavailable', { code: 'ECONNREFUSED' });
  const incomingTrace = 'a1b2c3d4e5f60708';
  await assert.rejects(
    runWithDiagContext(
      { env: {}, comp: 'service', op: 'send', trace: incomingTrace, monoNow },
      async () => {
        assert.equal(currentTraceId(), incomingTrace);
        // Span 1 recorded BEFORE annotateDiag({ stateDir }) — must still flush to annotated stateDir!
        await diagSpan({ phase: 'parse_args' }, () => { mono += 5; });
        annotateDiag({
          stateDir,
          app: 'antigravity',
          from: 'claude',
          client: 'claude-code',
          target_ref: hashRef('target', 'conv-1'),
          msg_ref: hashRef('msg', 'msg-1'),
        });
        await diagSpan({ phase: 'probe_target' }, () => { mono += 12; });
        await diagSpan({ phase: 'deliver_rpc' }, span => {
          mono += 20;
          span.annotate({ detail: 'rpc_connect_failed', http_status: 502 });
          throw originalErr;
        });
      },
    ),
    err => err === originalErr,
  );

  const failedTraceEvents = readDiagnosticEvents({ stateDir, trace: incomingTrace });
  assert.equal(failedTraceEvents.length, 4);
  assert.deepEqual(
    failedTraceEvents.map(e => [e.phase, e.ok, e.lvl]),
    [
      ['parse_args', true, 'debug'],
      ['probe_target', true, 'debug'],
      ['deliver_rpc', false, 'error'],
      ['finish', false, 'error'],
    ],
  );
  assert.equal(failedTraceEvents[2].reason, 'target_unavailable');
  assert.equal(failedTraceEvents[2].err_code, 'ECONNREFUSED');
  assert.equal(failedTraceEvents[2].detail, 'rpc_connect_failed');
  assert.equal(failedTraceEvents[2].http_status, 502);
  assert.equal(failedTraceEvents[2].ms, 20);
  assert.equal(failedTraceEvents[3].ms, 37);
  assert.equal(failedTraceEvents[3].target_ref, hashRef('target', 'conv-1'));

  // Slow phase trigger (>= slowPhaseMs) flushes prior buffered spans
  const slowPhaseTrace = '1111222233334444';
  await runWithDiagContext(
    { stateDir, env: {}, comp: 'service', op: 'list_conversations', trace: slowPhaseTrace, slowPhaseMs: 100, slowCallMs: 500, monoNow },
    async () => {
      await diagSpan({ phase: 'fast_step' }, () => { mono += 10; });
      await diagSpan({ phase: 'slow_step' }, () => { mono += 150; });
    },
  );
  const slowPhaseEvents = readDiagnosticEvents({ stateDir, trace: slowPhaseTrace });
  assert.deepEqual(
    slowPhaseEvents.map(e => [e.phase, e.lvl, e.ms]),
    [
      ['fast_step', 'debug', 10],
      ['slow_step', 'warn', 150],
      ['finish', 'info', 160],
    ],
  );

  // Slow outer call trigger (>= slowCallMs even when individual phases are fast)
  const slowCallTrace = '5555666677778888';
  await runWithDiagContext(
    { stateDir, env: {}, comp: 'service', op: 'list_conversations', trace: slowCallTrace, slowPhaseMs: 200, slowCallMs: 100, monoNow },
    async () => {
      await diagSpan({ phase: 'part_one' }, () => { mono += 60; });
      await diagSpan({ phase: 'part_two' }, () => { mono += 60; });
    },
  );
  const slowCallEvents = readDiagnosticEvents({ stateDir, trace: slowCallTrace });
  assert.deepEqual(
    slowCallEvents.map(e => [e.phase, e.lvl]),
    [
      ['part_one', 'debug'],
      ['part_two', 'debug'],
      ['finish', 'warn'],
    ],
  );
});

test('flight recorder respects info, quietSuccess, debug, error, off levels, 32-span ring cap, and concurrent AsyncLocalStorage isolation', async t => {
  // Buffer cap of 32 spans + chunked <= 4 KiB flush
  const capStateDir = makeTempDir(t);
  const capTrace = 'aaaaaaaaaaaaaaaa';
  await runWithDiagContext(
    { stateDir: capStateDir, env: {}, comp: 'service', op: 'send', trace: capTrace },
    async () => {
      for (let i = 0; i < 40; i++) {
        diagSpan({ phase: `step_${i}`, detail: `item_${i}` }, () => {});
      }
      annotateDiag({ ok: false, reason: 'delivery_unconfirmed', delivered: 'unknown', retry: 'inspect' });
    },
  );
  const capEvents = readDiagnosticEvents({ stateDir: capStateDir, trace: capTrace, limit: 100 });
  // 32 most recent buffered spans (step_8..step_39) + finish = 33
  assert.equal(capEvents.length, 33);
  assert.equal(capEvents[0].phase, 'step_8');
  assert.equal(capEvents[31].phase, 'step_39');
  assert.equal(capEvents[32].phase, 'finish');
  assert.equal(capEvents[32].delivered, 'unknown');

  // info level: quietSuccess suppresses healthy finish, non-quietSuccess writes finish only (no debug spans)
  const infoStateDir = makeTempDir(t);
  runWithDiagContext(
    { stateDir: infoStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'info' }, comp: 'mcp', op: 'initialize', quietSuccess: true },
    () => { diagSpan({ phase: 'init_step' }, () => {}); },
  );
  assert.equal(readDiagnosticEvents({ stateDir: infoStateDir }).length, 0);

  runWithDiagContext(
    { stateDir: infoStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'info' }, comp: 'service', op: 'send', quietSuccess: false },
    () => { diagSpan({ phase: 'inner_debug' }, () => {}); },
  );
  const infoEvents = readDiagnosticEvents({ stateDir: infoStateDir });
  assert.equal(infoEvents.length, 1);
  assert.equal(infoEvents[0].phase, 'finish');
  assert.equal(infoEvents[0].lvl, 'info');

  // debug level: writes every span including quietSuccess calls
  const debugStateDir = makeTempDir(t);
  runWithDiagContext(
    { stateDir: debugStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'mcp', op: 'initialize', quietSuccess: true },
    () => { diagSpan({ phase: 'debug_step' }, () => {}); },
  );
  const debugEvents = readDiagnosticEvents({ stateDir: debugStateDir });
  assert.deepEqual(debugEvents.map(e => e.phase), ['debug_step', 'finish']);

  // error level: ignores slow warn-only call, logs failed call
  const errStateDir = makeTempDir(t);
  let mono = 0;
  runWithDiagContext(
    { stateDir: errStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'error' }, comp: 'service', op: 'send', slowCallMs: 50, monoNow: () => mono },
    () => { mono += 100; },
  );
  assert.equal(readDiagnosticEvents({ stateDir: errStateDir }).length, 0);

  // off level: ignores even errors
  const offStateDir = makeTempDir(t);
  assert.throws(() => {
    runWithDiagContext(
      { stateDir: offStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'off' }, comp: 'service', op: 'send' },
      () => { throw new Error('silent'); },
    );
  }, /silent/);
  assert.equal(fs.existsSync(path.join(offStateDir, 'diagnostics')), false);

  // Concurrent async contexts keep distinct isolated traces
  const isoStateDir = makeTempDir(t);
  const [t1, t2] = await Promise.all([
    runWithDiagContext({ stateDir: isoStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'send', app: 'codex' }, async () => {
      await new Promise(r => setTimeout(r, 15));
      return currentTraceId();
    }),
    runWithDiagContext({ stateDir: isoStateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, comp: 'service', op: 'send', app: 'claude' }, async () => {
      await new Promise(r => setTimeout(r, 5));
      return currentTraceId();
    }),
  ]);
  assert.notEqual(t1, t2);
  assert.equal(readDiagnosticEvents({ stateDir: isoStateDir, trace: t1 })[0].app, 'codex');
  assert.equal(readDiagnosticEvents({ stateDir: isoStateDir, trace: t2 })[0].app, 'claude');
});

// ---------------------------------------------------------------------------
// 5. Readers: Filtering, Malformed-Line Skipping, 544 KiB Cap & Doctor View
// ---------------------------------------------------------------------------

test('readDiagnosticEvents skips malformed/oversized lines, re-sanitizes, caps reads at 544 KiB, and filters accurately', t => {
  const stateDir = makeTempDir(t);
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { mode: 0o700 });

  const now = Date.UTC(2026, 11, 11, 18, 0, 0);
  const lines = [
    'not-json-at-all',
    JSON.stringify({ v: 2, ts: '2026-12-11T17:50:00.000Z', comp: 'mcp', lvl: 'error' }), // wrong v
    JSON.stringify({ v: 1, ts: 'not-a-date', comp: 'mcp', lvl: 'error' }), // invalid ts
    JSON.stringify({ v: 1, ts: '2026-12-11T17:51:00.000Z', comp: 'mcp', lvl: 'info', detail: 'a'.repeat(1100) }), // >1024B
    JSON.stringify({
      v: 1,
      ts: '2026-12-11T17:10:00.000Z', // 50m ago
      pid: 111,
      comp: 'service',
      lvl: 'info',
      trace: '0000000000000001',
      op: 'list_conversations',
      app: 'codex',
      ok: true,
      ms: 25,
      injected_secret: 'MUST_BE_STRIPPED',
    }),
    JSON.stringify({
      v: 1,
      ts: '2026-12-11T17:55:00.000Z', // 5m ago
      pid: 222,
      comp: 'service',
      lvl: 'error',
      trace: '0000000000000002',
      op: 'send',
      app: 'claude',
      from: 'codex',
      ok: false,
      reason: 'target_unavailable',
      ms: 400,
    }),
  ];
  fs.writeFileSync(path.join(diagDir, 'bridge-20261211-00.jsonl'), `${lines.join('\n')}\n`);

  const all = readDiagnosticEvents({ stateDir, now });
  assert.equal(all.length, 2);
  assert.equal(Object.hasOwn(all[0], 'injected_secret'), false, 'reader must re-sanitize stored lines');
  assert.equal(all[0].trace, '0000000000000001');
  assert.equal(all[1].trace, '0000000000000002');

  assert.equal(readDiagnosticEvents({ stateDir, errorsOnly: true, now }).length, 1);
  assert.equal(readDiagnosticEvents({ stateDir, app: 'codex', now }).length, 1);
  assert.equal(readDiagnosticEvents({ stateDir, app: 'claude', now }).length, 1);
  assert.equal(readDiagnosticEvents({ stateDir, op: 'send', now }).length, 1);
  assert.equal(readDiagnosticEvents({ stateDir, sinceMs: 30 * 60_000, now }).length, 1);
  assert.equal(readDiagnosticEvents({ stateDir, limit: 1, now })[0].trace, '0000000000000002');

  // 544 KiB per-file read cap test
  const bigStateDir = makeTempDir(t);
  const bigDiagDir = path.join(bigStateDir, 'diagnostics');
  fs.mkdirSync(bigDiagDir, { mode: 0o700 });
  const sampleLine = `${JSON.stringify({
    v: 1,
    ts: '2026-12-11T17:59:00.000Z',
    pid: 1,
    comp: 'mcp',
    lvl: 'error',
    op: 'send',
    detail: 'line_padding_for_read_cap_test',
  })}\n`;
  const repeatCount = Math.ceil((MAX_READ_SEGMENT_BYTES + 80_000) / Buffer.byteLength(sampleLine, 'utf8'));
  const headSentinelLine = `${JSON.stringify({
    v: 1,
    ts: '2026-12-11T17:50:00.000Z',
    pid: 1,
    comp: 'mcp',
    lvl: 'error',
    op: 'send',
    detail: 'beyond_cap_head_sentinel',
  })}\n`;
  const tailSentinelLine = `${JSON.stringify({
    v: 1,
    ts: '2026-12-11T17:59:59.000Z',
    pid: 1,
    comp: 'mcp',
    lvl: 'error',
    op: 'send',
    detail: 'beyond_cap_tail_sentinel',
  })}\n`;
  fs.writeFileSync(path.join(bigDiagDir, 'bridge-20261211-00.jsonl'), headSentinelLine + sampleLine.repeat(repeatCount) + tailSentinelLine);

  const bounded = readDiagnosticEvents({ stateDir: bigStateDir, limit: 10_000, now });
  assert.ok(bounded.length > 100);
  assert.ok(!bounded.some(ev => ev.detail === 'beyond_cap_head_sentinel'), 'tail reader must cap per-file read to last 544 KiB');
  assert.ok(bounded.some(ev => ev.detail === 'beyond_cap_tail_sentinel'), 'tail reader must preserve newest events at EOF');
});

test('readRecentDoctorDiagnostics filters window, excludes bridge_doctor, includes error/warn/slow, and strips pid/host_pid/refs/v', t => {
  const stateDir = makeTempDir(t);
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { mode: 0o700 });
  const now = Date.UTC(2026, 11, 11, 18, 0, 0);

  const events = [
    // Too old (45m ago, outside 30m window)
    { v: 1, ts: '2026-12-11T17:15:00.000Z', pid: 10, comp: 'service', lvl: 'error', op: 'send', ok: false, reason: 'deadline' },
    // Excluded: op === 'bridge_doctor'
    { v: 1, ts: '2026-12-11T17:50:00.000Z', pid: 11, comp: 'service', lvl: 'error', op: 'bridge_doctor', ok: false, reason: 'caller_invalid' },
    // Excluded: fast healthy info
    { v: 1, ts: '2026-12-11T17:51:00.000Z', pid: 12, comp: 'service', lvl: 'info', op: 'send', ok: true, ms: 40 },
    // Included 1..7 (to also verify limit=6 keeps newest 6)
    { v: 1, ts: '2026-12-11T17:52:00.000Z', pid: 13, host_pid: 99, target_ref: '0123456789ab', msg_ref: 'abcdef012345', comp: 'codex', lvl: 'warn', op: 'send', detail: 'oldest_of_seven' },
    { v: 1, ts: '2026-12-11T17:53:00.000Z', pid: 14, host_pid: 99, target_ref: '0123456789ab', msg_ref: 'abcdef012345', comp: 'codex', lvl: 'info', op: 'rpc', ok: true, ms: 2500, detail: 'slow_event' },
    { v: 1, ts: '2026-12-11T17:54:00.000Z', pid: 15, comp: 'claude', lvl: 'error', op: 'send', ok: false, reason: 'target_unavailable', detail: 'ev_3' },
    { v: 1, ts: '2026-12-11T17:55:00.000Z', pid: 16, comp: 'antigravity', lvl: 'warn', op: 'host_request', ok: true, detail: 'ev_4' },
    { v: 1, ts: '2026-12-11T17:56:00.000Z', pid: 17, comp: 'opencode', lvl: 'error', op: 'send', ok: false, http_status: 502, detail: 'ev_5' },
    { v: 1, ts: '2026-12-11T17:57:00.000Z', pid: 18, comp: 'service', lvl: 'warn', op: 'list_conversations', counts: { partial: true }, detail: 'ev_6' },
    { v: 1, ts: '2026-12-11T17:58:00.000Z', pid: 19, host_pid: 77, target_ref: '111122223333', msg_ref: '444455556666', comp: 'service', lvl: 'error', op: 'send', ok: false, reason: 'deadline', detail: 'ev_7' },
  ];
  fs.writeFileSync(
    path.join(diagDir, 'bridge-20261211-00.jsonl'),
    `${events.map(e => JSON.stringify(e)).join('\n')}\n`,
  );

  const recent = readRecentDoctorDiagnostics({ stateDir, now });
  assert.equal(recent.length, 6);
  assert.deepEqual(
    recent.map(e => e.detail),
    ['slow_event', 'ev_3', 'ev_4', 'ev_5', 'ev_6', 'ev_7'],
  );
  for (const item of recent) {
    assert.equal(Object.hasOwn(item, 'pid'), false);
    assert.equal(Object.hasOwn(item, 'host_pid'), false);
    assert.equal(Object.hasOwn(item, 'target_ref'), false);
    assert.equal(Object.hasOwn(item, 'msg_ref'), false);
    assert.equal(Object.hasOwn(item, 'v'), false);
    assert.notEqual(item.op, 'bridge_doctor');
  }
});

// ---------------------------------------------------------------------------
// 6. CLI Viewer (`scripts/diagnostics.mjs`)
// ---------------------------------------------------------------------------

test('CLI parses flags, renders chronological table + JSONL, validates bad flags, and runs as standalone subprocess', async t => {
  assert.equal(parseDurationMs('45s'), 45_000);
  assert.equal(parseDurationMs('30m'), 30 * 60_000);
  assert.equal(parseDurationMs('2h'), 2 * 3_600_000);
  assert.equal(parseDurationMs('7d'), 7 * 86_400_000);
  assert.equal(parseDurationMs('0m'), null);
  assert.equal(parseDurationMs('abc'), null);
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KiB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.00 MiB');

  assert.equal(parseDiagnosticsArgs(['--tail', '999']).tail, 500, '--tail clamps to max 500');
  assert.throws(() => parseDiagnosticsArgs(['--tail', '0']));
  assert.throws(() => parseDiagnosticsArgs(['--trace', 'not-hex']));
  assert.throws(() => parseDiagnosticsArgs(['--app', 'invalid']));
  assert.throws(() => parseDiagnosticsArgs(['--op', 'invalid']));
  assert.throws(() => parseDiagnosticsArgs(['--since', '10w']));
  assert.throws(() => parseDiagnosticsArgs(['--bogus']));

  const stateDir = makeTempDir(t);
  const now = Date.now();
  diagEvent(
    { comp: 'service', lvl: 'info', op: 'list_conversations', app: 'codex', ok: true, ms: 18, trace: 'aaaabbbbccccdddd' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => now - 10_000 },
  );
  diagEvent(
    { comp: 'service', lvl: 'error', op: 'send', app: 'claude', from: 'codex', ok: false, reason: 'target_unavailable', ms: 95, trace: '1111222233334444', detail: 'inbox_gone' },
    { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug' }, now: () => now - 2_000 },
  );

  // Table output via real subprocess
  const { stdout: tableOut, stderr: tableErr } = await execFileAsync(process.execPath, [
    diagnosticsCliPath,
    '--state-dir', stateDir,
    '--since', '1h',
    '--tail', '10',
  ]);
  assert.equal(tableErr, '');
  assert.match(tableOut, /TIME \(UTC\)/);
  assert.match(tableOut, /list_conversations/);
  assert.match(tableOut, /codex->claude/);
  assert.match(tableOut, /reason=target_unavailable/);
  assert.match(tableOut, /Segments: 1 \(/);
  assert.match(tableOut, /MULTI_AGENT_BRIDGE_LOG=debug/);

  // JSONL + --errors + --trace + --app + --op
  const { stdout: jsonOut } = await execFileAsync(process.execPath, [
    diagnosticsCliPath,
    '--state-dir', stateDir,
    '--errors',
    '--trace', '1111222233334444',
    '--app', 'claude',
    '--op', 'send',
    '--json',
  ]);
  const jsonLines = jsonOut.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(jsonLines.length, 1);
  assert.equal(jsonLines[0].reason, 'target_unavailable');
  assert.equal(jsonLines[0].detail, 'inbox_gone');

  // --help exits 0
  const { stdout: helpOut } = await execFileAsync(process.execPath, [diagnosticsCliPath, '--help']);
  assert.match(helpOut, /--tail/);
  assert.match(helpOut, /--since/);
  assert.match(helpOut, /MULTI_AGENT_BRIDGE_LOG/);

  // Honors MULTI_AGENT_BRIDGE_STATE_DIR and --flag=value syntax when --state-dir is omitted
  const { stdout: envOut } = await execFileAsync(process.execPath, [
    diagnosticsCliPath,
    '--tail=1',
    '--op=send',
    '--since=1h',
    '--json',
  ], {
    env: { ...process.env, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir },
  });
  const envLines = envOut.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(envLines.length, 1);
  assert.equal(envLines[0].detail, 'inbox_gone');

  // Invalid flag exits 1 cleanly
  await assert.rejects(
    execFileAsync(process.execPath, [diagnosticsCliPath, '--trace', 'bad']),
    err => err.code === 1 && /Invalid --trace/.test(err.stderr),
  );
});

// ---------------------------------------------------------------------------
// 7. 4-Process Concurrency & Lock-Free Rollover Stress Test (Windows + POSIX)
// ---------------------------------------------------------------------------

test('4 concurrent OS processes append and roll over without locks, renameSync, corruption, or interleaved lines', async t => {
  const stateDir = makeTempDir(t);
  const workers = 4;
  const eventsPerWorker = 60;
  const maxSegmentBytes = 4096;
  const maxSegments = 4;

  const workerCode = `
    import { diagEvent, runWithDiagContext, diagSpan } from ${JSON.stringify(diagnosticsLibUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const stateDir = process.env.TEST_STATE_DIR;
    const count = Number(process.env.EVENTS_PER_WORKER);
    const maxSegmentBytes = Number(process.env.MAX_SEGMENT_BYTES);
    const maxSegments = Number(process.env.MAX_SEGMENTS);
    const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };

    for (let i = 0; i < count; i++) {
      if (i % 5 === 0) {
        runWithDiagContext({ stateDir, env, comp: 'service', op: 'send', app: 'codex', maxSegmentBytes, maxSegments }, () => {
          diagSpan({ phase: 'worker_span', detail: \`w\${workerId}_i\${i}\`, counts: { returned: i } }, () => {});
        });
      } else {
        diagEvent(
          {
            comp: 'mcp',
            lvl: i % 3 === 0 ? 'error' : 'info',
            op: 'rpc',
            app: 'antigravity',
            ok: i % 3 !== 0,
            ms: i,
            detail: \`worker_\${workerId}_event_\${i}\`,
          },
          { stateDir, env, maxSegmentBytes, maxSegments },
        );
      }
    }
  `;

  const spawnWorker = workerId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      env: {
        ...process.env,
        WORKER_ID: String(workerId),
        TEST_STATE_DIR: stateDir,
        EVENTS_PER_WORKER: String(eventsPerWorker),
        MAX_SEGMENT_BYTES: String(maxSegmentBytes),
        MAX_SEGMENTS: String(maxSegments),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', code => resolve({ workerId, code, stderr }));
  });

  const results = await Promise.all(Array.from({ length: workers }, (_, idx) => spawnWorker(idx)));
  for (const res of results) {
    assert.equal(res.code, 0, `worker ${res.workerId} failed`);
    assert.equal(res.stderr.length, 0, `worker ${res.workerId} wrote unexpected stderr`);
  }

  assert.equal(fs.existsSync(path.join(stateDir, 'state.lock')), false, 'lock-free writer must never create state.lock');

  const diagDir = path.join(stateDir, 'diagnostics');
  const files = fs.readdirSync(diagDir).sort();
  assert.ok(files.length >= 1, 'expected at least 1 segment after stress writes');
  assert.ok(files.length <= maxSegments, `expected <= ${maxSegments} surviving segments after pruning, got ${files.length}: ${files.join(', ')}`);

  // Validate EVERY raw line across EVERY surviving segment: zero torn/interleaved JSON lines!
  const seenPids = new Set();
  let totalRawLines = 0;
  for (const file of files) {
    assert.match(file, /^bridge-\d{8}-\d{2}\.jsonl$/);
    const content = fs.readFileSync(path.join(diagDir, file), 'utf8');
    assert.ok(content.endsWith('\n'), `${file} must end cleanly with newline`);
    const lines = content.slice(0, -1).split('\n');
    for (const line of lines) {
      totalRawLines++;
      assert.ok(Buffer.byteLength(`${line}\n`, 'utf8') <= MAX_LINE_BYTES, 'every line must stay <= 1024 bytes');
      const parsed = JSON.parse(line);
      assert.equal(parsed.v, 1);
      assert.ok(Number.isSafeInteger(parsed.pid) && parsed.pid > 0);
      seenPids.add(parsed.pid);
    }
  }
  assert.ok(totalRawLines > 0);
  assert.ok(seenPids.size >= 2, `expected multiple concurrent worker PIDs in surviving segments, saw ${seenPids.size}`);

  // Reader must parse every single surviving line cleanly without skipping any
  const readBack = readDiagnosticEvents({ stateDir, limit: 10_000 });
  assert.equal(readBack.length, totalRawLines, 'all surviving raw lines must be valid sanitized events');

  // Verify default constant remains 512 KiB and source never uses state.lock, renameSync, or Atomics.wait
  assert.equal(DEFAULT_MAX_SEGMENT_BYTES, 512 * 1024);
  const libSource = fs.readFileSync(path.join(repoRoot, 'lib', 'diagnostics.mjs'), 'utf8');
  assert.doesNotMatch(libSource, /\bstate\.lock\b|\brenameSync\b|\bAtomics\.wait\b|state-lock\.mjs/);
});

test('2-second active segment cache avoids per-write readdirSync calls', t => {
  const stateDir = makeTempDir(t);
  const originalReaddirSync = fs.readdirSync;
  let readdirCalls = 0;
  fs.readdirSync = function trackedReaddirSync(...args) {
    readdirCalls++;
    return originalReaddirSync.apply(this, args);
  };
  t.after(() => { fs.readdirSync = originalReaddirSync; });

  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };
  for (let i = 0; i < 20; i++) {
    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: `cached_write_${i}` }, { stateDir, env });
  }
  // Write 1 performs initial scan (+ 1 prune check on newly created segment); writes 2..20 hit cache (0 readdirSync).
  assert.ok(readdirCalls <= 2, `expected <= 2 readdirSync calls across 20 cached writes, got ${readdirCalls}`);
  assert.equal(readDiagnosticEvents({ stateDir, limit: 100 }).length, 20);
});

test('slowCallMs: Infinity suppresses slow-call flushes for long-poll tools and readRecentDoctorDiagnostics skips slow heuristic for claude_mod_inbox', async t => {
  const stateDir = makeTempDir(t);
  let mono = 1000;
  const monoNow = () => mono;

  // 1. Healthy 8.5s claude_mod_inbox long-poll with slowCallMs: Infinity performs 0 disk writes at warn & info levels.
  for (const env of [{}, { MULTI_AGENT_BRIDGE_LOG: 'info' }]) {
    await runWithDiagContext(
      { stateDir, env, comp: 'mcp', op: 'claude_mod_inbox', quietSuccess: true, slowCallMs: Infinity, monoNow },
      async () => { mono += 8500; },
    );
  }
  assert.equal(fs.existsSync(path.join(stateDir, 'diagnostics')), false, 'slowCallMs: Infinity healthy long-poll must write 0 bytes');

  // 2. Real error inside a slowCallMs: Infinity context still flushes normally.
  await assert.rejects(
    runWithDiagContext(
      { stateDir, env: {}, comp: 'mcp', op: 'claude_mod_inbox', quietSuccess: true, slowCallMs: Infinity, monoNow },
      async () => {
        mono += 4000;
        throw failure('Inbox disconnected', 'caller_changed');
      },
    ),
    { reason: 'caller_changed' },
  );
  const flushedErr = readDiagnosticEvents({ stateDir, op: 'claude_mod_inbox' });
  assert.equal(flushedErr.length, 1);
  assert.equal(flushedErr[0].ok, false);
  assert.equal(flushedErr[0].reason, 'caller_changed');

  // 3. readRecentDoctorDiagnostics excludes healthy slow claude_mod_inbox events (>=2000ms) while keeping warn/error claude_mod_inbox and other slow ops.
  const docStateDir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 11, 18, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };
  diagEvent(
    { comp: 'mcp', lvl: 'info', op: 'claude_mod_inbox', phase: 'finish', ok: true, ms: 8000 },
    { stateDir: docStateDir, env, now: () => now - 10_000 },
  );
  diagEvent(
    { comp: 'mcp', lvl: 'warn', op: 'claude_mod_inbox', phase: 'finish', ok: true, ms: 100, detail: 'inbox_warn' },
    { stateDir: docStateDir, env, now: () => now - 8_000 },
  );
  diagEvent(
    { comp: 'mcp', lvl: 'error', op: 'claude_mod_inbox', phase: 'finish', ok: false, ms: 50, reason: 'target_busy' },
    { stateDir: docStateDir, env, now: () => now - 6_000 },
  );
  diagEvent(
    { comp: 'service', lvl: 'info', op: 'send', phase: 'finish', ok: true, ms: 2500 },
    { stateDir: docStateDir, env, now: () => now - 4_000 },
  );

  const recent = readRecentDoctorDiagnostics({ stateDir: docStateDir, now, limit: 10 });
  assert.equal(recent.length, 3, `expected 3 events (healthy 8s claude_mod_inbox excluded), got ${JSON.stringify(recent)}`);
  assert.equal(recent.some(ev => ev.op === 'claude_mod_inbox' && ev.lvl === 'info' && ev.ok === true), false);
  assert.equal(recent.some(ev => ev.op === 'claude_mod_inbox' && ev.lvl === 'warn'), true);
  assert.equal(recent.some(ev => ev.op === 'claude_mod_inbox' && ev.lvl === 'error'), true);
  assert.equal(recent.some(ev => ev.op === 'send' && ev.ms === 2500), true);
});

test('R2-C4-P2#10b: diagnostics delegates unsafe NODE_DEBUG check solely to hasUnsafeNodeDebug with platform-appropriate case rules', t => {
  const stateDir = makeTempDir(t);

  if (process.platform === 'win32') {
    // On Windows, last-key-wins clearing earlier uppercase NODE_DEBUG allows diagnostic logging,
    // and lowercase unsafe keys suppress logging.
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false, detail: 'last_key_cleared' },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug', NODE_DEBUG: 'http', node_debug: '' } },
    );
    const events = readDiagnosticEvents({ stateDir });
    assert.equal(events.length, 1);
    assert.equal(events[0].detail, 'last_key_cleared');

    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false, detail: 'suppressed_lower' },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug', node_debug: 'http*' } },
    );
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false, detail: 'suppressed_last' },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug', node_debug: '', NODE_DEBUG: 'tls' } },
    );
    assert.equal(readDiagnosticEvents({ stateDir }).length, 1);
  } else {
    // On case-sensitive POSIX, lowercase node_debug cannot shadow active uppercase NODE_DEBUG.
    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false, detail: 'suppressed_posix_upper' },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug', NODE_DEBUG: 'http', node_debug: '' } },
    );
    assert.equal(readDiagnosticEvents({ stateDir }).length, 0);

    diagEvent(
      { comp: 'mcp', lvl: 'error', op: 'send', ok: false, detail: 'allowed_posix_lower_only' },
      { stateDir, env: { MULTI_AGENT_BRIDGE_LOG: 'debug', node_debug: 'http*' } },
    );
    assert.equal(readDiagnosticEvents({ stateDir }).length, 1);
  }
});

test('R8 C8-P2-4: rollover probe lstatSync errors invalidate segment cache and rescan cleanly without throwing', t => {
  const stateDir = makeTempDir(t);
  const fixedNow = Date.UTC(2026, 11, 28, 12, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };

  // 1. Seed segment 00 to populate segmentCache.
  diagEvent(
    { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'seed_seg_00' },
    { stateDir, env, now: () => fixedNow },
  );
  const diagDir = fs.realpathSync.native(path.join(stateDir, 'diagnostics'));
  const nextSegPath = path.join(diagDir, 'bridge-20261228-01.jsonl');

  // 2. Unexpected lstatSync error on segment 01 rollover probe invalidates cache and falls through to rescan cleanly.
  const origLstat = fs.lstatSync;
  const origReaddir = fs.readdirSync;
  let probeHits = 0;
  let readdirHits = 0;
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    if (opts?.throwIfNoEntry === false && path.resolve(String(target)) === path.resolve(nextSegPath)) {
      probeHits++;
      throw Object.assign(new Error('Simulated stat EBUSY'), { code: 'EBUSY', syscall: 'lstat' });
    }
    return origLstat(target, opts);
  });
  t.mock.method(fs, 'readdirSync', (...args) => {
    readdirHits++;
    return origReaddir(...args);
  });

  assert.doesNotThrow(() => {
    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'after_probe_ebusy' },
      { stateDir, env, now: () => fixedNow + 100 },
    );
  });
  assert.equal(probeHits, 1, 'next-segment rollover probe must have been invoked');
  assert.ok(readdirHits >= 1, 'probe error must invalidate cache and trigger full rescan');
  const afterFirst = readDiagnosticEvents({ stateDir, limit: 20 });
  assert.deepEqual(afterFirst.map(ev => ev.detail), ['seed_seg_00', 'after_probe_ebusy']);

  // 3. If segment 01 was externally created and its probe throws EACCES, rescan discovers 01 and appends there.
  fs.writeFileSync(
    nextSegPath,
    `${JSON.stringify({ v: 1, ts: '2026-12-28T12:00:01.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'external_seg_01' })}\n`,
    { mode: 0o600 },
  );
  probeHits = 0;
  readdirHits = 0;
  assert.doesNotThrow(() => {
    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'landed_in_seg_01' },
      { stateDir, env, now: () => fixedNow + 200 },
    );
  });
  assert.equal(probeHits, 1);
  assert.ok(readdirHits >= 1);
  const seg01Lines = fs.readFileSync(nextSegPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(seg01Lines.map(ev => ev.detail), ['external_seg_01', 'landed_in_seg_01']);
});

test('R9 C8-P1-4: appendPayloadToFileSink passes create:createdNew, rescans on missing without resurrecting pruned segments, and bounds read-only loops', t => {
  const fixedNow = Date.UTC(2026, 11, 28, 14, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };

  // 1. Pruned tail segment 02 disappears between listSegmentsInDir and tryAppendBuffer while peers advanced to 04:
  //    must NOT resurrect 02 (create: false) and must rescan straight to live tail 04.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);
    const seg02 = path.join(realDiag, 'bridge-20261228-02.jsonl');
    const seg04 = path.join(realDiag, 'bridge-20261228-04.jsonl');
    fs.writeFileSync(seg02, `${JSON.stringify({ v: 1, ts: '2026-12-28T14:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'old_02' })}\n`, { mode: 0o600 });

    const origLstat = fs.lstatSync;
    let simulatedPrune = false;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (!simulatedPrune && path.resolve(String(target)) === path.resolve(seg02)) {
        simulatedPrune = true;
        fs.unlinkSync(seg02);
        fs.writeFileSync(seg04, `${JSON.stringify({ v: 1, ts: '2026-12-28T14:00:01.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'peer_04' })}\n`, { mode: 0o600 });
        if (process.platform === 'win32') {
          throw Object.assign(new Error('STATUS_DELETE_PENDING'), { code: 'EPERM' });
        }
      }
      return origLstat(target, opts);
    });

    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'jumped_to_04' }, { stateDir, env, now: () => fixedNow });
    fs.lstatSync.mock.restore();
    assert.equal(simulatedPrune, true);
    assert.equal(fs.existsSync(seg02), false, 'pruned segment 02 must NEVER be resurrected behind newer segment 04');
    const seg04Lines = fs.readFileSync(seg04, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(seg04Lines.map(ev => ev.detail), ['peer_04', 'jumped_to_04']);
  }

  // 2. If diagnostics/ is manually cleared between scan and open, bounded rescan discovers empty dir and creates 00.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);
    const seg02 = path.join(realDiag, 'bridge-20261228-02.jsonl');
    const seg00 = path.join(realDiag, 'bridge-20261228-00.jsonl');
    fs.writeFileSync(seg02, `${JSON.stringify({ v: 1, ts: '2026-12-28T14:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'cleared_02' })}\n`, { mode: 0o600 });

    const origLstat = fs.lstatSync;
    let cleared = false;
    t.mock.method(fs, 'lstatSync', (target, opts) => {
      if (!cleared && path.resolve(String(target)) === path.resolve(seg02)) {
        cleared = true;
        fs.unlinkSync(seg02);
      }
      return origLstat(target, opts);
    });

    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'restarted_at_00' }, { stateDir, env, now: () => fixedNow });
    fs.lstatSync.mock.restore();
    assert.equal(cleared, true);
    assert.equal(fs.existsSync(seg02), false, 'cleared segment 02 must not be recreated');
    assert.equal(fs.existsSync(seg00), true, 'must create segment 00 with createdNew=true after clear');
    const seg00Lines = fs.readFileSync(seg00, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(seg00Lines.map(ev => ev.detail), ['restarted_at_00']);
  }

  // 3. Read-only directory: bounded rescans (<=2) fall back to candidateIndex++ (createdNew=true) and fail open without looping 100x.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);
    const seg00 = path.join(realDiag, 'bridge-20261228-00.jsonl');
    fs.writeFileSync(seg00, `${JSON.stringify({ v: 1, ts: '2026-12-28T14:00:00.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'ro_00' })}\n`, { mode: 0o600 });

    const origOpen = fs.openSync;
    let openAttempts = 0;
    t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
      if (String(target).startsWith(realDiag)) {
        openAttempts++;
        throw Object.assign(new Error('Read-only access denied'), { code: 'EACCES' });
      }
      return origOpen(target, flags, ...rest);
    });

    assert.doesNotThrow(() => {
      diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'should_not_loop_100x' }, { stateDir, env, now: () => fixedNow });
    });
    fs.openSync.mock.restore();
    assert.ok(openAttempts >= 1 && openAttempts <= 4, `expected bounded open attempts (<=4), got ${openAttempts}`);
  }
});

test('R9 C8-P2-5: pruneSegments never pushes deletion into the newest maxSegments window when activeName is older', t => {
  const stateDir = makeTempDir(t);
  const fixedNow = Date.UTC(2026, 11, 28, 15, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
  const realDiag = fs.realpathSync.native(diagDir);

  // Trigger a write that creates segment 00 (activeName = bridge-20261228-00.jsonl, createdNew = true),
  // and immediately before pruneSegments runs, simulate peers creating segments 01, 02, 03 (total 4 > maxSegments 3).
  const origWriteSync = fs.writeSync;
  let peersSeeded = false;
  t.mock.method(fs, 'writeSync', (fd, ...rest) => {
    const written = origWriteSync(fd, ...rest);
    if (!peersSeeded) {
      peersSeeded = true;
      for (const idx of ['01', '02', '03']) {
        fs.writeFileSync(
          path.join(realDiag, `bridge-20261228-${idx}.jsonl`),
          `${JSON.stringify({ v: 1, ts: '2026-12-28T15:00:01.000Z', pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail: `peer_${idx}` })}\n`,
          { mode: 0o600 },
        );
      }
    }
    return written;
  });

  diagEvent(
    { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'lagging_00' },
    { stateDir, env, now: () => fixedNow, maxSegments: 3 },
  );
  fs.writeSync.mock.restore();
  assert.equal(peersSeeded, true);

  const remaining = fs.readdirSync(realDiag).sort();
  assert.deepEqual(
    remaining,
    [
      'bridge-20261228-00.jsonl',
      'bridge-20261228-01.jsonl',
      'bridge-20261228-02.jsonl',
      'bridge-20261228-03.jsonl',
    ],
    'active lagging segment 00 must NOT push pruning into newest maxSegments window [01, 02, 03]',
  );
});

test('R10 C8-P1-3: backward NTP jump prunes stale future-dated segments (> +1d) and bounds readRecentDoctorDiagnostics upper timestamp', t => {
  const fixedNow = Date.UTC(2026, 11, 28, 12, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };

  // 1. Stale future-dated segments (> today + 1 UTC day) are pruned even when appending to an existing segment
  //    (needsPrune triggers without createdNew) and before count-based pruning so today's live logs survive.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);

    const writeSeg = (name, ts, detail) => {
      fs.writeFileSync(
        path.join(realDiag, name),
        `${JSON.stringify({ v: 1, ts, pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail })}\n`,
        { mode: 0o600 },
      );
    };
    writeSeg('bridge-20261228-00.jsonl', '2026-12-28T11:00:00.000Z', 'today_live');
    writeSeg('bridge-20261229-00.jsonl', '2026-12-29T00:05:00.000Z', 'tomorrow_skew_ok');
    writeSeg('bridge-20261230-00.jsonl', '2026-12-30T00:00:00.000Z', 'future_plus_2d');
    writeSeg('bridge-20300101-00.jsonl', '2030-01-01T00:00:00.000Z', 'future_2030_00');
    writeSeg('bridge-20300101-01.jsonl', '2030-01-01T01:00:00.000Z', 'future_2030_01');

    // Existing today-00 has space (createdNew = false), countLimit = 10 (> 5 segments),
    // so ONLY the futureCutoffUtcMs check in needsPrune triggers pruneSegments!
    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'today_appended' },
      { stateDir, env, now: () => fixedNow, maxSegments: 10 },
    );

    const remaining = fs.readdirSync(realDiag).sort();
    assert.deepEqual(
      remaining,
      ['bridge-20261228-00.jsonl', 'bridge-20261229-00.jsonl'],
      'stale future segments (> +1 UTC day) must be pruned while preserving today and +1d tolerance',
    );
    const todayEvents = fs.readFileSync(path.join(realDiag, 'bridge-20261228-00.jsonl'), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(todayEvents.map(e => e.detail), ['today_live', 'today_appended']);
  }

  // 2. When rolling over under a tight maxSegments cap with stale future segments present,
  //    future segments are pruned first so today's earlier live segment is NOT evicted.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);

    const line = (ts, detail) => `${JSON.stringify({ v: 1, ts, pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail })}\n`;
    fs.writeFileSync(path.join(realDiag, 'bridge-20261228-00.jsonl'), line('2026-12-28T11:55:00.000Z', 'today_00'), { mode: 0o600 });
    fs.writeFileSync(path.join(realDiag, 'bridge-20300501-00.jsonl'), line('2030-05-01T00:00:00.000Z', 'future_00'), { mode: 0o600 });
    fs.writeFileSync(path.join(realDiag, 'bridge-20300501-01.jsonl'), line('2030-05-01T00:01:00.000Z', 'future_01'), { mode: 0o600 });

    // Force rollover from 00 -> 01 with tiny maxSegmentBytes and maxSegments: 2.
    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'today_01' },
      { stateDir, env, now: () => fixedNow, maxSegmentBytes: 10, maxSegments: 2 },
    );

    const remaining = fs.readdirSync(realDiag).sort();
    assert.deepEqual(
      remaining,
      ['bridge-20261228-00.jsonl', 'bridge-20261228-01.jsonl'],
      'stale future segments must be pruned instead of evicting today_00 during rollover',
    );
  }

  // 3. readRecentDoctorDiagnostics filters out future-dated events (> now + 5m) so stale future segments
  //    (even +1d segments tolerated by pruning) never blind bridge_doctor's recent_diagnostics.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);

    const errLine = (msOffset, detail) => JSON.stringify({
      v: 1,
      ts: new Date(fixedNow + msOffset).toISOString(),
      pid: 1,
      comp: 'mcp',
      lvl: 'error',
      op: 'send',
      ok: false,
      detail,
    });

    // Today's segment: 2 real recent errors + 1 within +5m skew tolerance + 1 just over +5m.
    fs.writeFileSync(
      path.join(realDiag, 'bridge-20261228-00.jsonl'),
      [
        errLine(-120_000, 'real_err_1'),
        errLine(-30_000, 'real_err_2'),
        errLine(4 * 60_000, 'minor_skew_err'),
        errLine(5 * 60_000 + 1000, 'too_far_future_today'),
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    // Tomorrow's segment (+1d): 10 stale future errors (> limit 6) that sit at the tail of scan order.
    const futureLines = Array.from({ length: 10 }, (_, i) => errLine(24 * 3600_000 + i * 1000, `stale_future_${i}`));
    fs.writeFileSync(
      path.join(realDiag, 'bridge-20261229-00.jsonl'),
      futureLines.join('\n') + '\n',
      { mode: 0o600 },
    );

    const recent = readRecentDoctorDiagnostics({ stateDir, now: fixedNow, limit: 6 });
    assert.deepEqual(
      recent.map(ev => ev.detail),
      ['real_err_1', 'real_err_2', 'minor_skew_err'],
      'stale future events (> now + 5m) must be excluded so real recent errors remain visible',
    );
  }
});

test('R12 C8-P2-4: appendPayloadToFileSink fails open after 2 missing rescans without resurrecting pruned lower segments behind burst frontier', t => {
  const stateDir = makeTempDir(t);
  const fixedNow = Date.UTC(2026, 11, 28, 16, 0, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };
  const diagDir = path.join(stateDir, 'diagnostics');
  fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
  const realDiag = fs.realpathSync.native(diagDir);

  const line = detail => `${JSON.stringify({
    v: 1,
    ts: '2026-12-28T16:00:00.000Z',
    pid: 1,
    comp: 'mcp',
    lvl: 'info',
    op: 'rpc',
    detail,
  })}\n`;

  const seg = idx => path.join(realDiag, `bridge-20261228-${String(idx).padStart(2, '0')}.jsonl`);
  // Initial frontier at 02; each attempt sees the candidate pruned while peers jump ahead: 02 -> 05 -> 08 -> 11.
  fs.writeFileSync(seg(2), line('peer_02'), { mode: 0o600 });

  const jumps = new Map([[2, 5], [5, 8], [8, 11]]);
  const origLstat = fs.lstatSync;
  let simulatedMisses = 0;
  t.mock.method(fs, 'lstatSync', (target, opts) => {
    const resolved = path.resolve(String(target));
    for (const [fromIdx, toIdx] of jumps.entries()) {
      if (resolved === path.resolve(seg(fromIdx))) {
        jumps.delete(fromIdx);
        simulatedMisses++;
        fs.unlinkSync(seg(fromIdx));
        fs.writeFileSync(seg(toIdx), line(`peer_${toIdx}`), { mode: 0o600 });
        if (process.platform === 'win32') {
          throw Object.assign(new Error('STATUS_DELETE_PENDING'), { code: 'EPERM' });
        }
        break;
      }
    }
    return origLstat(target, opts);
  });

  assert.doesNotThrow(() => {
    diagEvent({ comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'burst_lagging_event' }, { stateDir, env, now: () => fixedNow });
  });
  fs.lstatSync.mock.restore();

  assert.equal(simulatedMisses, 3, 'must exhaust initial attempt plus 2 rescans (02 -> 05 -> 08)');
  assert.equal(fs.existsSync(seg(9)), false, 'must fail open instead of creating candidateIndex + 1 (09) behind live frontier 11');
  assert.deepEqual(
    fs.readdirSync(realDiag).sort(),
    ['bridge-20261228-11.jsonl'],
    'only the live frontier segment 11 may exist on disk',
  );
});

test('R12 C8-P2-4: pruneSegments enforces maxSegments cap across UTC midnight clock rollback within +1d tolerance window', t => {
  const fixedNow = Date.UTC(2026, 11, 28, 23, 55, 0);
  const env = { MULTI_AGENT_BRIDGE_LOG: 'debug' };

  const writeSeg = (dir, name, ts, detail) => {
    fs.writeFileSync(
      path.join(dir, name),
      `${JSON.stringify({ v: 1, ts, pid: 1, comp: 'mcp', lvl: 'info', op: 'rpc', detail })}\n`,
      { mode: 0o600 },
    );
  };

  // 1. Creating today-00 while 3 tomorrow (+1d tolerance) segments exist must prune tomorrow-00,
  //    keeping <= maxSegments (3) instead of leaving maxSegments + 1 (4) on disk.
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);

    writeSeg(realDiag, 'bridge-20261229-00.jsonl', '2026-12-29T00:01:00.000Z', 'tomorrow_00');
    writeSeg(realDiag, 'bridge-20261229-01.jsonl', '2026-12-29T00:02:00.000Z', 'tomorrow_01');
    writeSeg(realDiag, 'bridge-20261229-02.jsonl', '2026-12-29T00:03:00.000Z', 'tomorrow_02');

    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'rollback_today_00' },
      { stateDir, env, now: () => fixedNow, maxSegments: 3 },
    );

    const remaining = fs.readdirSync(realDiag).sort();
    assert.equal(remaining.length, 3, `must never leave maxSegments + 1 segments on disk, got: ${remaining.join(', ')}`);
    assert.deepEqual(
      remaining,
      ['bridge-20261228-00.jsonl', 'bridge-20261229-01.jsonl', 'bridge-20261229-02.jsonl'],
    );
  }

  // 2. Subsequent rollover to today-01 while today-00 and 3 tomorrow (+1d) segments exist also stays at maxSegments (3).
  {
    const stateDir = makeTempDir(t);
    const diagDir = path.join(stateDir, 'diagnostics');
    fs.mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const realDiag = fs.realpathSync.native(diagDir);

    writeSeg(realDiag, 'bridge-20261228-00.jsonl', '2026-12-28T23:54:00.000Z', 'rollback_today_00');
    writeSeg(realDiag, 'bridge-20261229-00.jsonl', '2026-12-29T00:01:00.000Z', 'tomorrow_00');
    writeSeg(realDiag, 'bridge-20261229-01.jsonl', '2026-12-29T00:02:00.000Z', 'tomorrow_01');
    writeSeg(realDiag, 'bridge-20261229-02.jsonl', '2026-12-29T00:03:00.000Z', 'tomorrow_02');

    diagEvent(
      { comp: 'mcp', lvl: 'info', op: 'rpc', detail: 'rollback_today_01' },
      { stateDir, env, now: () => fixedNow, maxSegmentBytes: 10, maxSegments: 3 },
    );

    const remaining = fs.readdirSync(realDiag).sort();
    assert.equal(remaining.length, 3, `rollover after midnight rollback must cap at maxSegments (3), got: ${remaining.join(', ')}`);
    assert.deepEqual(
      remaining,
      ['bridge-20261228-01.jsonl', 'bridge-20261229-01.jsonl', 'bridge-20261229-02.jsonl'],
    );
  }
});
