import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CallDeadlineError, remainingMs, startCall } from '../lib/call-time.mjs';
import { findOpenCodeBinary, resolveOpenCodeConfigDir } from '../lib/providers/opencode/binary.mjs';
import { sendOpenCodePrompt } from '../lib/providers/opencode/client.mjs';
import {
  basicAuthHeader,
  discoverOpenCodeRegistrations,
  discoverOpenCodeRegistrationsAsync,
  hasLiveOrDamagedRegistration,
  isStopError,
  MAX_SERVICE_FILE_BYTES,
  parseLoopbackRequestUrl,
  probeOpenCodeService,
  requestBounded,
  resolveLiveOpenCodeService,
  resolveOpenCodeStateDir,
  validateLoopbackUrl,
} from '../lib/providers/opencode/service.mjs';

async function startStubServer(t, handler) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    handler(req, res);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    server,
  };
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-svc-'));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function win32StateDirShim(realDir) {
  const virtualDir = 'C:\\opencode-state';
  const realRoot = fs.realpathSync(realDir);
  const toReal = target => {
    const norm = path.win32.normalize(target);
    if (norm === virtualDir) return realDir;
    if (norm.startsWith(`${virtualDir}\\`)) {
      return path.join(realDir, ...norm.slice(virtualDir.length + 1).split('\\'));
    }
    return target;
  };
  const toVirtual = resolved => {
    if (resolved === realRoot) return virtualDir;
    if (resolved.startsWith(`${realRoot}${path.sep}`)) {
      return path.win32.join(virtualDir, resolved.slice(realRoot.length + 1).split(path.sep).join('\\'));
    }
    return resolved;
  };
  return {
    stateDir: virtualDir,
    fsImpl: {
      lstatSync: (p, ...args) => fs.lstatSync(toReal(p), ...args),
      readdirSync: (p, ...args) => fs.readdirSync(toReal(p), ...args),
      realpathSync: (p, ...args) => toVirtual(fs.realpathSync(toReal(p), ...args)),
      openSync: (p, ...args) => fs.openSync(toReal(p), ...args),
      fstatSync: (...args) => fs.fstatSync(...args),
      readSync: (...args) => fs.readSync(...args),
      closeSync: (...args) => fs.closeSync(...args),
    },
  };
}

test('validateLoopbackUrl enforces strict loopback http:// URLs and never leaks credentials in errors', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4096'), 'http://127.0.0.1:4096');
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4096/'), 'http://127.0.0.1:4096');
  assert.equal(validateLoopbackUrl('http://[::1]:4096'), 'http://[::1]:4096');
  assert.equal(validateLoopbackUrl('http://localhost:4096/'), 'http://localhost:4096');
  assert.equal(validateLoopbackUrl('HTTP://LOCALHOST:80'), 'http://localhost:80');
  assert.equal(validateLoopbackUrl('http://127.0.0.1:65535'), 'http://127.0.0.1:65535');

  const invalidUrls = [
    '',
    'https://127.0.0.1:4096',
    'http://192.168.1.10:4096',
    'http://evil.example:4096',
    'http://127.0.0.1.evil.example:4096',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:04096',
    'http://opencode:SECRET_PW_999@127.0.0.1:4096',
    'http://@127.0.0.1:4096',
    'http://127.0.0.1:4096/api',
    'http://127.0.0.1:4096/?token=SECRET_PW_999',
    'http://127.0.0.1:4096/#frag',
    'http://127.1:4096',
    'http://0x7f000001:4096',
    ' http://127.0.0.1:4096',
    'http://127.0.0.1:4096\r\n',
    null,
    1234,
  ];
  for (const candidate of invalidUrls) {
    assert.throws(
      () => validateLoopbackUrl(candidate),
      err => err.reason === 'invalid_argument' && !err.message.includes('SECRET_PW_999'),
      `must reject ${String(candidate)}`,
    );
    assert.throws(
      () => validateLoopbackUrl(candidate, { reason: 'state_unavailable' }),
      err => err.reason === 'state_unavailable' && !err.message.includes('SECRET_PW_999'),
      `must honor state_unavailable for ${String(candidate)}`,
    );
  }
});

test('basicAuthHeader encodes credentials safely and rejects control characters without echoing secrets', () => {
  assert.equal(basicAuthHeader('opencode', ''), null);
  assert.equal(basicAuthHeader('opencode', undefined), null);
  assert.equal(
    basicAuthHeader('opencode', 'my-secret'),
    `Basic ${Buffer.from('opencode:my-secret', 'utf8').toString('base64')}`,
  );
  assert.equal(
    basicAuthHeader('custom-user', 'p@ss'),
    `Basic ${Buffer.from('custom-user:p@ss', 'utf8').toString('base64')}`,
  );
  assert.throws(
    () => basicAuthHeader('opencode', 'bad\r\nSECRET_HDR'),
    err => err.reason === 'route_unverified' && !err.message.includes('SECRET_HDR'),
  );
  assert.throws(
    () => basicAuthHeader('bad:user', 'pw'),
    err => err.reason === 'route_unverified',
  );
});

test('discovery honors priority order (seam > env URL > serviceFile > service.json > service-*.json) and rejects symlinks & oversized files', async t => {
  const root = makeTempDir(t);
  const stateHome = path.join(root, 'xdg-state');
  const ocStateDir = path.join(stateHome, 'opencode');
  fs.mkdirSync(ocStateDir, { recursive: true });

  const deadServer = await startStubServer(t, (_req, res) => { res.writeHead(500); res.end(); });
  const deadUrl = deadServer.url;
  await new Promise(resolve => deadServer.server.close(resolve));

  const channelPassword = 'CHANNEL_SECRET_42';
  const liveChannel = await startStubServer(t, (req, res) => {
    const expectedAuth = basicAuthHeader('opencode', channelPassword);
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0-beta', pid: process.pid }));
  });

  // service.json is dead -> falls back to live sibling service-beta.json
  fs.writeFileSync(path.join(ocStateDir, 'service.json'), JSON.stringify({
    url: deadUrl, pid: 2147483000, version: '2.5.0', password: 'DEAD_PASSWORD',
  }));
  fs.writeFileSync(path.join(ocStateDir, 'service-beta.json'), JSON.stringify({
    url: liveChannel.url, pid: process.pid, version: '2.5.0-beta', password: channelPassword,
  }));

  const env = { XDG_STATE_HOME: stateHome };
  assert.equal(resolveOpenCodeStateDir(env), ocStateDir);
  const resolvedChannel = await resolveLiveOpenCodeService({ env });
  assert.equal(resolvedChannel.origin, liveChannel.url);
  assert.equal(resolvedChannel.channel, 'beta');
  assert.equal(resolvedChannel.version, '2.5.0-beta');

  // Explicit MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE overrides default dir and never falls through.
  const explicitFile = path.join(root, 'custom-service.json');
  fs.writeFileSync(explicitFile, JSON.stringify({
    url: liveChannel.url, pid: process.pid, version: '2.5.0-beta', password: channelPassword,
  }));
  const byFile = await resolveLiveOpenCodeService({
    env: { ...env, MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: explicitFile },
  });
  assert.equal(byFile.source, 'file');

  // Explicit MULTI_AGENT_BRIDGE_OPENCODE_URL overrides service file.
  const envUrlServer = await startStubServer(t, (req, res) => {
    const expected = basicAuthHeader('custom', 'ENV_SECRET_PW');
    if (req.headers.authorization !== expected) {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 999 }));
  });
  const byEnvUrl = await resolveLiveOpenCodeService({
    env: {
      ...env,
      MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: explicitFile,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: envUrlServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'custom',
      OPENCODE_SERVER_PASSWORD: 'ENV_SECRET_PW',
    },
  });
  assert.equal(byEnvUrl.source, 'env');
  assert.equal(byEnvUrl.origin, envUrlServer.url);

  // Seam overrides env URL.
  const bySeam = await resolveLiveOpenCodeService({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:1' },
    opencode: { url: envUrlServer.url, username: 'custom', password: 'ENV_SECRET_PW' },
  });
  assert.equal(bySeam.source, 'seam');

  // Oversized registration file (> 64 KiB) is refused fail-closed.
  const bigFile = path.join(root, 'oversized.json');
  fs.writeFileSync(bigFile, JSON.stringify({ url: liveChannel.url, pid: 1, pad: 'x'.repeat(MAX_SERVICE_FILE_BYTES + 128) }));
  await assert.rejects(
    resolveLiveOpenCodeService({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: bigFile } }),
    err => err.reason === 'state_unavailable',
  );

  // Symlinked state directory (Windows junction / POSIX symlink) is refused fail-closed.
  const realTarget = path.join(root, 'real-oc');
  fs.mkdirSync(realTarget, { recursive: true });
  fs.writeFileSync(path.join(realTarget, 'service.json'), JSON.stringify({ url: liveChannel.url, pid: process.pid, version: '2.5.0-beta', password: channelPassword }));
  const linkParent = path.join(root, 'link-state');
  fs.mkdirSync(linkParent, { recursive: true });
  const linkedOcDir = path.join(linkParent, 'opencode');
  fs.symlinkSync(realTarget, linkedOcDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    resolveLiveOpenCodeService({ env: { XDG_STATE_HOME: linkParent } }),
    err => err.reason === 'state_unavailable',
  );

  // Symlinked service.json file is also refused when the OS allows creating file symlinks.
  const symDir = path.join(root, 'file-sym');
  fs.mkdirSync(symDir, { recursive: true });
  const symFile = path.join(symDir, 'service.json');
  let fileSymlinkCreated = false;
  try {
    fs.symlinkSync(explicitFile, symFile, 'file');
    fileSymlinkCreated = true;
  } catch { /* Windows without Developer Mode may refuse file symlinks */ }
  if (fileSymlinkCreated) {
    await assert.rejects(
      resolveLiveOpenCodeService({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: symFile } }),
      err => err.reason === 'state_unavailable',
    );
  }
});

test('OpenCode discovery retries vanished registrations and honors Windows filename casing', async t => {
  const stateDir = makeTempDir(t);
  const names = process.platform === 'win32' ? ['Service.JSON', 'SERVICE-Beta.JsOn'] : ['service.json', 'service-Beta.json'];
  for (const name of names) {
    fs.writeFileSync(path.join(stateDir, name), JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid }));
  }
  for (const discover of [discoverOpenCodeRegistrations, discoverOpenCodeRegistrationsAsync]) {
    let gap = true;
    let listGap = true;
    const fsImpl = Object.create(fs);
    fsImpl.readdirSync = (...args) => {
      if (listGap) {
        listGap = false;
        throw Object.assign(new Error(), { code: 'ENOENT' });
      }
      return fs.readdirSync(...args);
    };
    fsImpl.openSync = (...args) => {
      if (gap) {
        gap = false;
        throw Object.assign(new Error(), { code: 'ENOENT' });
      }
      return fs.openSync(...args);
    };
    const result = await discover({ env: {}, opencode: { stateDir }, fsImpl });
    assert.deepEqual(result.registrations.map(reg => reg.channel), ['default', 'Beta']);
    assert.equal(result.issues.length, 0);
  }
});

test('OpenCode out-of-range PIDs are damaged registrations, never evidence of standalone mode', async t => {
  const stateDir = makeTempDir(t);
  const url = 'http://127.0.0.1:4096';
  for (const pid of [2 ** 31, 2 ** 53]) {
    fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({ url, pid }));
    const result = await discoverOpenCodeRegistrationsAsync({ env: {}, opencode: { stateDir } });
    assert.equal(result.issues[0]?.reason, 'state_unavailable');
    assert.equal(hasLiveOrDamagedRegistration(result), true);
    const probe = await probeOpenCodeService({
      env: {}, opencode: { url, fetch: async () => Response.json({ version: '2.6.0', pid }) },
    });
    assert.equal(probe.reason, 'protocol_incompatible');
  }
});

test('OpenCode info rejects explicit legacy servers and keeps arbitrary version text out of diagnostics', async () => {
  const options = version => ({
    env: {},
    opencode: { url: 'http://127.0.0.1:4096', fetch: async () => Response.json({ version, pid: 123 }) },
  });
  for (const legacy of ['0.9.4', 'v0.8.2-beta', '1.8.1', 'v1.9.0-beta']) {
    const probe = await probeOpenCodeService(options(legacy));
    assert.equal(probe.reason, 'protocol_incompatible');
    await assert.rejects(resolveLiveOpenCodeService(options(legacy)), error => error.reason === probe.reason);
  }
  for (const version of ['unknown', 'custom_build_marker', '2.6.0-beta+custom_build_marker']) {
    const probe = await probeOpenCodeService(options(version));
    assert.equal(probe.reachable, true);
    assert.equal(probe.version, version.startsWith('2.') ? '2.6.0' : 'unknown');
    assert.doesNotMatch(JSON.stringify(probe), /custom_build_marker/);
  }
});

test('probeOpenCodeService verifies PID/version, classifies v1 404/401/403/503/500/redirects, and never leaks passwords', async t => {
  const root = makeTempDir(t);
  const secretPassword = 'ULTRA_SECRET_OPENCODE_PASS_777';
  const expectedAuth = basicAuthHeader('opencode', secretPassword);
  let mode = 'ok';
  let redirectHit = false;

  const redirectTarget = await startStubServer(t, (_req, res) => {
    redirectHit = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
  });

  const stub = await startStubServer(t, (req, res) => {
    if (mode === '404') { res.writeHead(404); res.end('Not Found'); return; }
    if (mode === '401') { res.writeHead(401); res.end('Unauthorized'); return; }
    if (mode === '403') { res.writeHead(403); res.end('Forbidden'); return; }
    if (mode === '503') { res.writeHead(503); res.end('Starting'); return; }
    if (mode === '500') { res.writeHead(500); res.end('Boom'); return; }
    if (mode === 'redirect') { res.writeHead(302, { Location: `${redirectTarget.url}/api/info` }); res.end(); return; }
    if (mode === 'bad_pid') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ version: '2.5.0', pid: process.pid + 1 })); return; }
    if (mode === 'bad_ver') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ version: '2.4.0', pid: process.pid })); return; }
    if (mode === 'bad_json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{not-json'); return; }
    assert.equal(req.headers.authorization, expectedAuth);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
  });

  const serviceFile = path.join(root, 'service.json');
  fs.writeFileSync(serviceFile, JSON.stringify({
    url: stub.url, pid: process.pid, version: '2.5.0', password: secretPassword,
  }));
  const env = { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile };

  // Valid 200 matching PID & version
  const ok = await probeOpenCodeService({ env });
  assert.equal(ok.reachable, true);
  assert.equal(ok.version, '2.5.0');
  assert.equal(ok.pid, process.pid);
  assert.doesNotMatch(JSON.stringify(ok), new RegExp(`${secretPassword}|${expectedAuth.slice(6)}`));

  // Failure matrix + password redaction check
  for (const [nextMode, expectedReason, pattern] of [
    ['404', 'protocol_incompatible', /OpenCode v2/],
    ['401', 'route_unverified', /credentials/i],
    ['403', 'route_unverified', /credentials/i],
    ['503', 'route_unavailable', /starting/i],
    ['500', 'route_unavailable', /error|unavailable/i],
    ['redirect', 'route_unverified', /redirect/i],
    ['bad_pid', 'route_unverified', /PID/],
    ['bad_ver', 'route_unverified', /version/],
    ['bad_json', 'protocol_incompatible', /OpenCode v2/],
  ]) {
    mode = nextMode;
    const probed = await probeOpenCodeService({ env });
    assert.equal(probed.reachable, false, nextMode);
    assert.equal(probed.reason, expectedReason, `${nextMode}: got ${probed.reason}`);
    assert.match(probed.detail, pattern, nextMode);
    assert.doesNotMatch(JSON.stringify(probed), new RegExp(`${secretPassword}|Basic `), `${nextMode} leaked credentials`);
    await assert.rejects(
      resolveLiveOpenCodeService({ env }),
      err => err.reason === expectedReason && !err.message.includes(secretPassword),
      `${nextMode} resolveLiveOpenCodeService`,
    );
  }
  assert.equal(redirectHit, false, 'redirect target must never be contacted');
});

test('resolveOpenCodeConfigDir and findOpenCodeBinary isolate Windows/POSIX envs and honor last-key case-insensitive overrides', t => {
  const root = makeTempDir(t);
  const customConfig = path.join(root, 'custom-oc-cfg');
  const xdgConfig = path.join(root, 'xdg-cfg');
  assert.equal(resolveOpenCodeConfigDir({ OPENCODE_CONFIG_DIR: customConfig, XDG_CONFIG_HOME: xdgConfig }), customConfig);
  assert.equal(resolveOpenCodeConfigDir({ XDG_CONFIG_HOME: '/home/alice/.xdg-cfg' }, { platform: 'posix' }), '/home/alice/.xdg-cfg/opencode');
  assert.equal(resolveOpenCodeConfigDir({ HOME: '/home/alice' }, { platform: 'darwin' }), '/home/alice/.config/opencode');
  assert.equal(resolveOpenCodeConfigDir({ USERPROFILE: 'C:\\Users\\alice' }, { platform: 'win32' }), 'C:\\Users\\alice\\.config\\opencode');

  // Relative and UNC/SMB paths in XDG_CONFIG_HOME, OPENCODE_CONFIG_DIR, XDG_STATE_HOME are ignored and fall back to local home.
  assert.equal(
    resolveOpenCodeConfigDir({ OPENCODE_CONFIG_DIR: '\\\\evil\\share\\cfg', XDG_CONFIG_HOME: './rel-cfg', USERPROFILE: 'C:\\Users\\alice' }, { platform: 'win32' }),
    'C:\\Users\\alice\\.config\\opencode',
  );
  assert.equal(
    resolveOpenCodeConfigDir({ OPENCODE_CONFIG_DIR: './rel-cfg', XDG_CONFIG_HOME: 'relative/xdg', HOME: '/home/alice' }, { platform: 'darwin' }),
    '/home/alice/.config/opencode',
  );
  assert.equal(
    resolveOpenCodeStateDir({ XDG_STATE_HOME: '\\\\evil\\share\\state', USERPROFILE: 'C:\\Users\\alice' }, { platform: 'win32' }),
    'C:\\Users\\alice\\.local\\state\\opencode',
  );
  assert.equal(
    resolveOpenCodeStateDir({ XDG_STATE_HOME: './rel-state', HOME: '/home/alice' }, { platform: 'darwin' }),
    '/home/alice/.local/state/opencode',
  );

  // Quoted Windows PATH entries (e.g. "C:\Program Files\OpenCode") are trimmed and unquoted before isLocalAbsolutePath.
  const quotedExe = 'C:\\Program Files\\OpenCode\\opencode.exe';
  assert.equal(
    findOpenCodeBinary(
      { PATH: ' "C:\\Program Files\\OpenCode" ; ./relative ', USERPROFILE: '', APPDATA: '', LOCALAPPDATA: '' },
      { platform: 'win32', exists: candidate => candidate === quotedExe },
    ),
    quotedExe,
  );

  // Missing-binary isolation on Windows (all 4 env vars empty -> null even if host has opencode installed!)
  assert.equal(
    findOpenCodeBinary({ PATH: '', LOCALAPPDATA: '', APPDATA: '', USERPROFILE: '' }, { platform: 'win32' }),
    null,
  );
  // Last-key case-insensitive Windows override: later empty PATH beats earlier mixed-case Path!
  const fakeWinBinDir = 'C:\\Users\\alice\\win-bin';
  const fakeWinExe = 'C:\\Users\\alice\\win-bin\\opencode.exe';
  const existing = new Set([fakeWinExe, 'C:\\Users\\alice\\.opencode\\bin\\opencode.exe', 'C:\\Users\\alice\\AppData\\Roaming\\npm\\opencode.cmd']);
  const probe = candidate => existing.has(candidate);

  assert.equal(
    findOpenCodeBinary(
      { Path: fakeWinBinDir, PATH: '', LocalAppData: 'C:\\x', LOCALAPPDATA: '', AppData: 'C:\\Users\\alice\\AppData\\Roaming', APPDATA: '', UserProfile: 'C:\\Users\\alice', USERPROFILE: '' },
      { platform: 'win32', exists: probe },
    ),
    null,
    'last-key empty PATH/APPDATA/LOCALAPPDATA/USERPROFILE overrides must win on Windows',
  );
  assert.equal(
    findOpenCodeBinary({ USERPROFILE: 'C:\\Users\\alice', PATH: '', APPDATA: '', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    'C:\\Users\\alice\\.opencode\\bin\\opencode.exe',
  );
  assert.equal(
    findOpenCodeBinary({ USERPROFILE: '', PATH: '', APPDATA: 'C:\\Users\\alice\\AppData\\Roaming', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\opencode.cmd',
  );
  assert.equal(
    findOpenCodeBinary({ MULTI_AGENT_BRIDGE_OPENCODE_BIN: fakeWinExe, PATH: '', USERPROFILE: '', APPDATA: '', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    fakeWinExe,
  );
  // Relative override fails closed
  assert.equal(
    findOpenCodeBinary({ MULTI_AGENT_BRIDGE_OPENCODE_BIN: 'opencode.exe', PATH: fakeWinBinDir }, { platform: 'win32', exists: probe }),
    null,
  );

  // POSIX paths
  const posixExisting = new Set(['/home/alice/.local/bin/opencode']);
  assert.equal(
    findOpenCodeBinary({ HOME: '/home/alice', PATH: '' }, { platform: 'darwin', exists: c => posixExisting.has(c) }),
    '/home/alice/.local/bin/opencode',
  );
  assert.equal(
    findOpenCodeBinary({ HOME: '', PATH: '' }, { platform: 'darwin', exists: c => posixExisting.has(c) }),
    null,
  );

  // discoverOpenCodeRegistrations with isolated empty env returns empty without probing host home.
  const emptyDiscovery = discoverOpenCodeRegistrations({ env: {} });
  assert.deepEqual(emptyDiscovery, { configured: false, registrations: [], issues: [] });
});

function runChildEval(code, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    child.once('error', reject);
    child.once('close', codeOut => resolve({ code: codeOut, stdout }));
  });
}

test('security H1: bypasses HTTP_PROXY/NODE_USE_ENV_PROXY, blocks NODE_DEBUG=http with access_denied, and verifies localhost DNS strictly loopback before sending credentials', async t => {
  const secretPw = 'DIRECT_LOOPBACK_SECRET_1';
  let trapHits = 0;
  let realHits = 0;
  let receivedAuth = null;

  const trapProxy = await startStubServer(t, (_req, res) => {
    trapHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '9.9.9', pid: 999 }));
  });
  const realServer = await startStubServer(t, (req, res) => {
    realHits++;
    receivedAuth = req.headers.authorization ?? null;
    if (req.headers.authorization !== basicAuthHeader('opencode', secretPw)) {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 555 }));
  });

  const serviceUrl = pathToFileURL(path.resolve('lib/providers/opencode/service.mjs')).href;

  // 1. NODE_USE_ENV_PROXY=1 + HTTP_PROXY pointing at trap proxy must NOT touch trap proxy and reaches real loopback server directly.
  const proxyChild = await runChildEval(
    `import { probeOpenCodeService } from ${JSON.stringify(serviceUrl)};
     const res = await probeOpenCodeService({ env: process.env });
     console.log(JSON.stringify(res));`,
    {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: trapProxy.url,
      http_proxy: trapProxy.url,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: realServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: secretPw,
    },
  );
  assert.equal(proxyChild.code, 0);
  const proxyOut = JSON.parse(proxyChild.stdout.trim());
  assert.equal(proxyOut.reachable, true);
  assert.equal(proxyOut.version, '2.5.0');
  assert.equal(trapHits, 0, 'trap HTTP_PROXY must never receive loopback traffic or credentials');
  assert.equal(realHits, 1);

  // 2. NODE_DEBUG=http fails closed with access_denied (deliveryUnknown: false) without making any HTTP request.
  const hitsBeforeDebug = realHits;
  const debugChild = await runChildEval(
    `import { probeOpenCodeService, resolveLiveOpenCodeService } from ${JSON.stringify(serviceUrl)};
     const probe = await probeOpenCodeService({ env: process.env });
     let thrown = null;
     try { await resolveLiveOpenCodeService({ env: process.env }); } catch (e) { thrown = { reason: e.reason, deliveryUnknown: e.deliveryUnknown }; }
     console.log(JSON.stringify({ probe, thrown }));`,
    {
      NODE_DEBUG: 'http',
      MULTI_AGENT_BRIDGE_OPENCODE_URL: realServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: secretPw,
    },
  );
  assert.equal(debugChild.code, 0);
  const debugOut = JSON.parse(debugChild.stdout.trim());
  assert.equal(debugOut.probe.reachable, false);
  assert.equal(debugOut.probe.reason, 'access_denied');
  assert.deepEqual(debugOut.thrown, { reason: 'access_denied', deliveryUnknown: false });
  assert.equal(realHits, hitsBeforeDebug, 'NODE_DEBUG=http must block requests before touching network');

  // 3. Poisoned localhost DNS (non-loopback IP) fails closed BEFORE connecting or sending Authorization header.
  receivedAuth = null;
  const hitsBeforeDns = realHits;
  const poisonedLookupSingle = (_host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts?.all) callback(null, [{ address: '127.0.0.1', family: 4 }, { address: '93.184.216.34', family: 4 }]);
    else callback(null, '93.184.216.34', 4);
  };
  const dnsProbe = await probeOpenCodeService({
    opencode: { url: `http://localhost:${realServer.port}`, password: secretPw, lookup: poisonedLookupSingle },
  });
  assert.equal(dnsProbe.reachable, false);
  assert.equal(dnsProbe.reason, 'route_unverified');
  assert.match(dnsProbe.detail, /non-loopback/i);
  await assert.rejects(
    resolveLiveOpenCodeService({
      opencode: { url: `http://localhost:${realServer.port}`, password: secretPw, lookup: poisonedLookupSingle },
    }),
    err => err.reason === 'route_unverified' && err.deliveryUnknown === false,
  );
  assert.equal(realHits, hitsBeforeDns);
  assert.equal(receivedAuth, null);

  // 4. Non-strict loopback IP (127.0.0.2) is also rejected fail-closed.
  const nonStrictLookup = (_host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts?.all) callback(null, [{ address: '127.0.0.2', family: 4 }]);
    else callback(null, '127.0.0.2', 4);
  };
  const nonStrictProbe = await probeOpenCodeService({
    opencode: { url: `http://localhost:${realServer.port}`, password: secretPw, lookup: nonStrictLookup },
  });
  assert.equal(nonStrictProbe.reachable, false);
  assert.equal(nonStrictProbe.reason, 'route_unverified');
});

test('security H2 & L10d: stalled 200 OK body aborts promptly on timeoutMs and AbortSignal (both node:http and fetchImpl), and rejects invalid UTF-8', async t => {
  let mode = 'stall';
  const stub = await startStubServer(t, (_req, res) => {
    if (mode === 'stall') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      // Intentionally never ends response body.
      return;
    }
    if (mode === 'bad_utf8') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.from([0x7b, 0x22, 0x76, 0x22, 0x3a, 0xff, 0xfe, 0x7d]));
      return;
    }
    if (mode === 'pid_zero') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 0 }));
      return;
    }
  });

  // 1. Stalled body times out promptly via timeoutMs.
  const t0 = Date.now();
  const timedOut = await probeOpenCodeService({ opencode: { url: stub.url }, timeoutMs: 120 });
  const elapsedMs = Date.now() - t0;
  assert.equal(timedOut.reachable, false);
  assert.equal(timedOut.reason, 'route_unverified');
  assert.ok(elapsedMs < 3000, `stalled body must abort within timeoutMs, took ${elapsedMs}ms`);

  // 2. Stalled body aborts promptly via parent AbortSignal.
  const ac = new AbortController();
  const t1 = Date.now();
  setTimeout(() => ac.abort(new Error('cancel-stalled')), 80);
  await assert.rejects(
    resolveLiveOpenCodeService({ opencode: { url: stub.url }, signal: ac.signal, timeoutMs: 10_000 }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );
  assert.ok(Date.now() - t1 < 3000, 'parent AbortSignal must cancel stalled body promptly');

  // 3. Injected fetchImpl with stalled ReadableStream cancels reader and aborts within timeoutMs.
  let cancelled = false;
  const stalledFetch = async () => ({
    status: 200,
    body: {
      getReader() {
        return {
          read() { return new Promise(() => {}); },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
    },
  });
  const t2 = Date.now();
  await assert.rejects(
    requestBounded(`${stub.url}/api/info`, { timeoutMs: 100, fetchImpl: stalledFetch }),
    err => err.code === 'OPENCODE_TIMEOUT',
  );
  assert.equal(cancelled, true, 'reader.cancel() must be invoked on timeout');
  assert.ok(Date.now() - t2 < 3000);

  // 4. Invalid UTF-8 bytes fail closed as protocol_incompatible (fatal TextDecoder).
  mode = 'bad_utf8';
  const badUtf8 = await probeOpenCodeService({ opencode: { url: stub.url } });
  assert.equal(badUtf8.reachable, false);
  assert.equal(badUtf8.reason, 'protocol_incompatible');

  // 5. pid: 0 in /api/info is invalid and rejected (L10a).
  mode = 'pid_zero';
  const pidZero = await probeOpenCodeService({ opencode: { url: stub.url } });
  assert.equal(pidZero.reachable, false);
  assert.equal(pidZero.reason, 'protocol_incompatible');
});

test('security M8 & L10a: rejects UNC/relative service files, pid <= 0, symlinks, POSIX unsafe perms, and retries transient EBUSY cleanly', async t => {
  const root = makeTempDir(t);
  const serviceFile = path.join(root, 'service.json');
  fs.writeFileSync(serviceFile, JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid, version: '2.5.0' }));

  // 1. UNC and relative MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE fail closed with state_unavailable.
  for (const [badPath, platform] of [
    ['\\\\evil\\share\\service.json', 'win32'],
    ['./service.json', 'win32'],
    ['./service.json', 'darwin'],
    ['relative/service.json', 'linux'],
  ]) {
    const disc = discoverOpenCodeRegistrations({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: badPath },
      platform,
    });
    assert.equal(disc.registrations.length, 0, badPath);
    assert.equal(disc.issues.length, 1, badPath);
    assert.equal(disc.issues[0].reason, 'state_unavailable', badPath);
  }

  // 2. Poisoned non-loopback URL in service.json -> state_unavailable; poisoned env URL -> invalid_argument.
  const poisonedFile = path.join(root, 'poisoned-service.json');
  fs.writeFileSync(poisonedFile, JSON.stringify({ url: 'http://evil.example:4096', pid: process.pid, version: '2.5.0' }));
  const discPoisonFile = discoverOpenCodeRegistrations({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: poisonedFile } });
  assert.equal(discPoisonFile.issues[0]?.reason, 'state_unavailable');

  const discPoisonEnv = discoverOpenCodeRegistrations({ env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://evil.example:4096' } });
  assert.equal(discPoisonEnv.issues[0]?.reason, 'invalid_argument');

  // 3. pid: 0 and negative pid in service.json are rejected with state_unavailable; hasLiveOrDamagedRegistration never treats pid: 0 as live.
  for (const badPid of [0, -1, 1.5]) {
    const badPidFile = path.join(root, `pid-${badPid}.json`);
    fs.writeFileSync(badPidFile, JSON.stringify({ url: 'http://127.0.0.1:4096', pid: badPid, version: '2.5.0' }));
    const disc = discoverOpenCodeRegistrations({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: badPidFile } });
    assert.equal(disc.registrations.length, 0);
    assert.equal(disc.issues[0]?.reason, 'state_unavailable');
  }
  assert.equal(hasLiveOrDamagedRegistration({ issues: [], registrations: [{ fromDisk: true, pid: 0 }] }), false);
  assert.equal(hasLiveOrDamagedRegistration({ issues: [], registrations: [{ fromDisk: true, pid: process.pid }] }), true);

  // 4. Transient EBUSY on openSync retries and succeeds cleanly.
  let openAttempts = 0;
  const flakyFs = {
    lstatSync: (...a) => fs.lstatSync(...a),
    realpathSync: (...a) => fs.realpathSync(...a),
    fstatSync: (...a) => fs.fstatSync(...a),
    readSync: (...a) => fs.readSync(...a),
    closeSync: (...a) => fs.closeSync(...a),
    readdirSync: (...a) => fs.readdirSync(...a),
    openSync: (...a) => {
      openAttempts++;
      if (openAttempts <= 2) {
        const err = new Error('resource busy');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.openSync(...a);
    },
  };
  const retried = discoverOpenCodeRegistrations({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
    fsImpl: flakyFs,
  });
  assert.equal(openAttempts, 3);
  assert.equal(retried.issues.length, 0);
  assert.equal(retried.registrations.length, 1);
  assert.equal(retried.registrations[0].origin, 'http://127.0.0.1:4096');

  // 5. Symlinked service.json (verified deterministically via lstatSync / ELOOP even without Windows symlink privileges).
  const symlinkFs = {
    ...flakyFs,
    openSync: (...a) => fs.openSync(...a),
    lstatSync: target => {
      const real = fs.lstatSync(target);
      if (path.resolve(target) === path.resolve(serviceFile)) {
        return { ...real, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => true };
      }
      return real;
    },
  };
  const symDisc = discoverOpenCodeRegistrations({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
    fsImpl: symlinkFs,
  });
  assert.equal(symDisc.registrations.length, 0);
  assert.equal(symDisc.issues[0]?.reason, 'state_unavailable');

  // 6. POSIX world-writable directory / file rejected fail-closed.
  const worldWritableFs = {
    lstatSync: target => {
      const real = fs.lstatSync(target);
      return {
        dev: real.dev,
        ino: real.ino,
        size: real.size,
        uid: typeof process.getuid === 'function' ? process.getuid() : 1000,
        mode: real.isDirectory() ? 0o40777 : 0o100644,
        isDirectory: () => real.isDirectory(),
        isFile: () => real.isFile(),
        isSymbolicLink: () => false,
      };
    },
    realpathSync: () => '/var/state/opencode',
    openSync: (...a) => fs.openSync(...a),
    fstatSync: (...a) => fs.fstatSync(...a),
    readSync: (...a) => fs.readSync(...a),
    closeSync: (...a) => fs.closeSync(...a),
    readdirSync: (...a) => fs.readdirSync(...a),
  };
  const wwDisc = discoverOpenCodeRegistrations({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: '/var/state/opencode/service.json' },
    platform: 'linux',
    fsImpl: {
      ...worldWritableFs,
      lstatSync: target => ({
        dev: 1,
        ino: target.endsWith('.json') ? 2 : 1,
        size: 100,
        uid: typeof process.getuid === 'function' ? process.getuid() : 1000,
        mode: target.endsWith('.json') ? 0o100644 : 0o40777,
        isDirectory: () => !target.endsWith('.json'),
        isFile: () => target.endsWith('.json'),
        isSymbolicLink: () => false,
      }),
    },
  });
  assert.equal(wwDisc.registrations.length, 0);
  assert.equal(wwDisc.issues[0]?.reason, 'state_unavailable');
});

test('Wave 1C: pre-connect ECONNREFUSED sets route_unavailable with deliveryUnknown=false', async t => {
  const closed = await startStubServer(t, (_req, res) => { res.writeHead(200); res.end('{}'); });
  const closedUrl = closed.url;
  await new Promise(resolve => closed.server.close(resolve));

  await assert.rejects(
    requestBounded(`${closedUrl}/api/session/ses_1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'msg_1', text: 'hi' }),
    }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );
});

test('Wave 1C: dead-PID service.json skips HTTP probe completely and never leaks Basic Auth header', async t => {
  const root = makeTempDir(t);
  let hits = 0;
  let receivedAuth = null;
  const bystander = await startStubServer(t, (req, res) => {
    hits++;
    receivedAuth = req.headers.authorization ?? null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 2147483000 }));
  });

  const serviceFile = path.join(root, 'service.json');
  fs.writeFileSync(serviceFile, JSON.stringify({
    url: bystander.url,
    pid: 2147483000,
    version: '2.5.0',
    password: 'STALE_SECRET_NEVER_LEAK',
  }));
  const env = { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile };

  const probed = await probeOpenCodeService({ env });
  assert.equal(probed.reachable, false);
  assert.equal(probed.reason, 'route_unavailable');
  assert.equal(hits, 0, 'dead PID registration must not send HTTP requests');
  assert.equal(receivedAuth, null, 'Basic Auth header must never be sent to a stale port');

  await assert.rejects(
    resolveLiveOpenCodeService({ env }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );
  assert.equal(hits, 0);

  // Injected isAlive override: false blocks even process.pid, true allows synthetic PID.
  const liveFile = path.join(root, 'live-service.json');
  fs.writeFileSync(liveFile, JSON.stringify({
    url: bystander.url,
    pid: process.pid,
    version: '2.5.0',
    password: 'STALE_SECRET_NEVER_LEAK',
  }));
  const blockedByHook = await probeOpenCodeService({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: liveFile },
    isAlive: () => false,
  });
  assert.equal(blockedByHook.reachable, false);
  assert.equal(blockedByHook.reason, 'route_unavailable');
  assert.equal(hits, 0);

  const allowedByHook = await probeOpenCodeService({
    env,
    isAlive: pid => pid === 2147483000,
  });
  assert.equal(allowedByHook.reachable, true);
  assert.equal(hits, 1);
});

test('Wave 1C: atomic-rewrite retry recovers transient empty/truncated JSON without blocking the event loop, and fails closed after stabilization', async t => {
  const root = makeTempDir(t);
  const serviceFile = path.join(root, 'service.json');
  const validPayload = JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid, version: '2.5.0' });

  // 1. Async rewrite retry recovers when empty/truncated service.json finishes writing, while event-loop timers keep firing!
  fs.writeFileSync(serviceFile, '{"url":"http://127.0.0.1:');
  let timerTicks = 0;
  const tickInterval = setInterval(() => { timerTicks++; }, 5);
  const rewriteTimer = setTimeout(() => {
    fs.writeFileSync(serviceFile, validPayload);
  }, 45);
  let asyncRecovered;
  try {
    asyncRecovered = await discoverOpenCodeRegistrationsAsync({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
    });
  } finally {
    clearInterval(tickInterval);
    clearTimeout(rewriteTimer);
  }
  assert.equal(asyncRecovered.issues.length, 0);
  assert.equal(asyncRecovered.registrations.length, 1);
  assert.equal(asyncRecovered.registrations[0].origin, 'http://127.0.0.1:4096');
  assert.ok(timerTicks >= 1, `event loop must stay responsive during async retries (got ${timerTicks} ticks)`);

  // 2. Permanently truncated file fails closed with state_unavailable after ~250ms stabilization window.
  const brokenFile = path.join(root, 'broken.json');
  fs.writeFileSync(brokenFile, '{"url":"http://127.0.0.1:');
  const t0 = Date.now();
  const broken = await discoverOpenCodeRegistrationsAsync({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: brokenFile },
  });
  const elapsed = Date.now() - t0;
  assert.equal(broken.registrations.length, 0);
  assert.equal(broken.issues[0]?.reason, 'state_unavailable');
  assert.ok(elapsed >= 200 && elapsed < 1500, `stabilization window should be ~250ms, took ${elapsed}ms`);

  // 3. AbortSignal cancels async EBUSY / truncated retry immediately.
  let ebusyAttempts = 0;
  const busyFs = {
    lstatSync: (...a) => fs.lstatSync(...a),
    realpathSync: (...a) => fs.realpathSync(...a),
    fstatSync: (...a) => fs.fstatSync(...a),
    readSync: (...a) => fs.readSync(...a),
    closeSync: (...a) => fs.closeSync(...a),
    readdirSync: (...a) => fs.readdirSync(...a),
    openSync: () => {
      ebusyAttempts++;
      const err = new Error('busy');
      err.code = 'EBUSY';
      throw err;
    },
  };
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(new Error('cancel-retry')), 35);
  const tCancel = Date.now();
  try {
    await assert.rejects(
      discoverOpenCodeRegistrationsAsync({
        env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
        fsImpl: busyFs,
        signal: ac.signal,
      }),
      err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
    );
  } finally {
    clearTimeout(abortTimer);
  }
  assert.ok(ebusyAttempts >= 1);
  assert.ok(Date.now() - tCancel < 500, 'async retry must cancel promptly on AbortSignal');

  // 4. Sync discoverOpenCodeRegistrations also retries transient truncated JSON and succeeds cleanly.
  let syncReadCount = 0;
  const truncatedSyncFs = {
    lstatSync: target => {
      const real = fs.lstatSync(target);
      if (path.resolve(target) === path.resolve(serviceFile)) {
        const len = syncReadCount < 2 ? 0 : Buffer.byteLength(validPayload);
        return { ...real, size: len, mtimeMs: Date.now(), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
      return real;
    },
    realpathSync: (...a) => fs.realpathSync(...a),
    openSync: (...a) => {
      syncReadCount++;
      return fs.openSync(...a);
    },
    fstatSync: fd => {
      const real = fs.fstatSync(fd);
      const len = syncReadCount <= 2 ? 0 : Buffer.byteLength(validPayload);
      return { ...real, size: len, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    },
    readSync: (fd, buf, offset, length, position) => {
      if (syncReadCount <= 2) return 0;
      return fs.readSync(fd, buf, offset, length, position);
    },
    closeSync: (...a) => fs.closeSync(...a),
    readdirSync: (...a) => fs.readdirSync(...a),
  };
  const syncRecovered = discoverOpenCodeRegistrations({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
    fsImpl: truncatedSyncFs,
  });
  assert.equal(syncReadCount, 3);
  assert.equal(syncRecovered.issues.length, 0);
  assert.equal(syncRecovered.registrations.length, 1);
});

test('C5-P2#5: parseLoopbackRequestUrl and requestBounded accept explicit loopback port :80 and reject implicit-port URLs', async t => {
  // 1. Explicit :80 parses cleanly with port === 80 across all allowed loopback hosts and paths/queries.
  assert.deepEqual(parseLoopbackRequestUrl('http://127.0.0.1:80/api/info'), {
    host: '127.0.0.1',
    port: 80,
    reqPath: '/api/info',
  });
  assert.deepEqual(parseLoopbackRequestUrl('http://localhost:80/api/info?foo=bar'), {
    host: 'localhost',
    port: 80,
    reqPath: '/api/info?foo=bar',
  });
  assert.deepEqual(parseLoopbackRequestUrl('http://[::1]:80/api/info'), {
    host: '::1',
    port: 80,
    reqPath: '/api/info',
  });
  assert.deepEqual(parseLoopbackRequestUrl('HTTP://LOCALHOST:80'), {
    host: 'localhost',
    port: 80,
    reqPath: '/',
  });
  assert.deepEqual(parseLoopbackRequestUrl('http://127.0.0.1:80?x=1'), {
    host: '127.0.0.1',
    port: 80,
    reqPath: '/?x=1',
  });
  assert.deepEqual(parseLoopbackRequestUrl('http://127.0.0.1:4096/api/session?limit=5'), {
    host: '127.0.0.1',
    port: 4096,
    reqPath: '/api/session?limit=5',
  });

  // 2. Implicit-port URLs and spoofed/invalid variants continue to fail closed with invalid_argument.
  const rejected = [
    'http://127.0.0.1/api/info',
    'http://localhost/api/info',
    'http://[::1]/api/info',
    'http://127.0.0.1',
    'http://127.0.0.1:/api/info',
    'http://127.0.0.1/api:80',
    'http://127.0.0.1?x=:80',
    'http://127.0.0.1:080/api/info',
    'http://127.0.0.1:0/api/info',
    'http://127.0.0.1:65536/api/info',
    'http://127.1:80/api/info',
    'http://user:pass@127.0.0.1:80/api/info',
    'http://127.0.0.1:80@evil.example/api/info',
    'https://127.0.0.1:80/api/info',
    'http://evil.example:80/api/info',
    ' http://127.0.0.1:80/api/info',
    '',
    null,
  ];
  for (const candidate of rejected) {
    assert.throws(
      () => parseLoopbackRequestUrl(candidate),
      err => err.reason === 'invalid_argument' && err.deliveryUnknown === false,
      `must reject ${String(candidate)}`,
    );
  }

  // 3. End-to-end validateLoopbackUrl -> probeOpenCodeService -> requestBounded succeeds on explicit :80.
  for (const origin of ['http://127.0.0.1:80', 'http://localhost:80', 'http://[::1]:80']) {
    let seenUrl = null;
    const probed = await probeOpenCodeService({
      opencode: {
        url: origin,
        fetch: async url => {
          seenUrl = url;
          return {
            status: 200,
            async arrayBuffer() {
              return Buffer.from(JSON.stringify({ version: '2.5.0', pid: process.pid }), 'utf8');
            },
          };
        },
      },
    });
    assert.equal(probed.reachable, true, origin);
    assert.equal(probed.version, '2.5.0', origin);
    assert.equal(seenUrl, `${origin}/api/info`);
  }

  // 4. Default node:http path in requestBounded receives port: 80 for explicit :80 URLs.
  let seenHttpOptions = null;
  const { EventEmitter } = await import('node:events');
  const httpMock = t.mock.method(http, 'request', (options, callback) => {
    seenHttpOptions = options;
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = true;
      res.destroy = () => {};
      queueMicrotask(() => {
        callback(res);
        res.emit('data', Buffer.from('{"ok":true}', 'utf8'));
        res.emit('end');
      });
    };
    req.destroy = () => {};
    return req;
  });
  try {
    const res = await requestBounded('http://127.0.0.1:80/api/info');
    assert.equal(res.status, 200);
    assert.equal(res.text, '{"ok":true}');
    assert.equal(seenHttpOptions.host, '127.0.0.1');
    assert.equal(seenHttpOptions.port, 80);
    assert.equal(seenHttpOptions.path, '/api/info');
  } finally {
    httpMock.mock.restore();
  }

  // 5. Implicit-port URL in requestBounded fails before invoking fetchImpl.
  let fetchCalled = false;
  await assert.rejects(
    requestBounded('http://127.0.0.1/api/info', {
      fetchImpl: async () => { fetchCalled = true; return { status: 200 }; },
    }),
    err => err.reason === 'invalid_argument' && err.deliveryUnknown === false,
  );
  assert.equal(fetchCalled, false);
});

test('R2-C5#2: readServiceRegistrationOnce uses bigint stats, checks 64-bit NTFS ino/size/mtimeNs/ctimeNs and bytesRead===opened.size, and preserves BigInt POSIX checks', async t => {
  const root = makeTempDir(t);
  const serviceFile = path.join(root, 'service.json');
  const payload = JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid, version: '2.5.0' });
  fs.writeFileSync(serviceFile, payload, { mode: 0o600 });
  const payloadBytes = BigInt(Buffer.byteLength(payload));
  const baseIno = 9007199254740992n; // 2^53: baseIno and baseIno + 1n are indistinguishable as IEEE-754 Number!

  const makeBigintStat = (base, overrides = {}) => ({
    dev: typeof base.dev === 'bigint' ? base.dev : BigInt(base.dev),
    ino: typeof base.ino === 'bigint' ? base.ino : BigInt(base.ino),
    size: typeof base.size === 'bigint' ? base.size : BigInt(base.size),
    mtimeNs: typeof base.mtimeNs === 'bigint' ? base.mtimeNs : BigInt(Math.trunc(base.mtimeMs ?? Date.now())) * 1_000_000n,
    ctimeNs: typeof base.ctimeNs === 'bigint' ? base.ctimeNs : BigInt(Math.trunc(base.ctimeMs ?? Date.now())) * 1_000_000n,
    mtimeMs: typeof base.mtimeMs === 'bigint' ? base.mtimeMs : BigInt(Math.trunc(base.mtimeMs ?? Date.now())),
    uid: typeof base.uid === 'bigint' ? base.uid : (typeof base.uid === 'number' ? BigInt(base.uid) : 0n),
    mode: typeof base.mode === 'bigint' ? base.mode : (typeof base.mode === 'number' ? BigInt(base.mode) : 0o100600n),
    isFile: () => base.isFile(),
    isDirectory: () => base.isDirectory(),
    isSymbolicLink: () => base.isSymbolicLink(),
    ...overrides,
  });

  // 1. 64-bit NTFS ino mismatch beyond 2^53 between before (lstat) and opened (fstat) triggers SERVICE_FILE_CHANGED and retries.
  {
    const seenBigint = [];
    let attempt = 0;
    const inoRaceFs = {
      lstatSync: (target, options) => {
        seenBigint.push(Boolean(options?.bigint));
        const real = fs.lstatSync(target, options);
        if (path.resolve(target) === path.resolve(serviceFile)) {
          return makeBigintStat(real, { ino: baseIno, size: payloadBytes });
        }
        return real;
      },
      realpathSync: (...a) => fs.realpathSync(...a),
      openSync: (...a) => { attempt++; return fs.openSync(...a); },
      fstatSync: (fd, options) => {
        seenBigint.push(Boolean(options?.bigint));
        const real = fs.fstatSync(fd, options);
        // Attempt 1 flips bit 0 above 2^53 (9007199254740993n vs 9007199254740992n); attempt 2 matches.
        return makeBigintStat(real, { ino: attempt === 1 ? baseIno + 1n : baseIno, size: payloadBytes });
      },
      readSync: (...a) => fs.readSync(...a),
      closeSync: (...a) => fs.closeSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
    };
    const res = discoverOpenCodeRegistrations({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
      fsImpl: inoRaceFs,
    });
    assert.equal(attempt, 2, '64-bit ino difference above 2^53 must be detected and retried');
    assert.ok(seenBigint.length > 0 && seenBigint.every(Boolean), 'all lstatSync/fstatSync calls must pass { bigint: true }');
    assert.equal(res.issues.length, 0);
    assert.equal(res.registrations.length, 1);
  }

  // 2. Same dev/ino but changed mtimeNs or ctimeNs between opened and after triggers SERVICE_FILE_CHANGED and retries.
  for (const field of ['mtimeNs', 'ctimeNs', 'size']) {
    let opens = 0;
    let fileLstats = 0;
    const mutationFs = {
      lstatSync: (target, options) => {
        const real = fs.lstatSync(target, options);
        if (path.resolve(target) === path.resolve(serviceFile)) {
          fileLstats++;
          const base = makeBigintStat(real, { ino: baseIno, size: payloadBytes, mtimeNs: 1000n, ctimeNs: 2000n });
          // First attempt's trailing lstat (fileLstats === 2) mutates the target field.
          if (fileLstats === 2) {
            return { ...base, [field]: base[field] + 1n };
          }
          return base;
        }
        return real;
      },
      realpathSync: (...a) => fs.realpathSync(...a),
      openSync: (...a) => { opens++; return fs.openSync(...a); },
      fstatSync: (fd, options) => makeBigintStat(fs.fstatSync(fd, options), { ino: baseIno, size: payloadBytes, mtimeNs: 1000n, ctimeNs: 2000n }),
      readSync: (...a) => fs.readSync(...a),
      closeSync: (...a) => fs.closeSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
    };
    const res = discoverOpenCodeRegistrations({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
      fsImpl: mutationFs,
    });
    assert.equal(opens, 2, `${field} change between fstat and trailing lstat must trigger SERVICE_FILE_CHANGED retry`);
    assert.equal(res.issues.length, 0);
    assert.equal(res.registrations.length, 1);
  }

  // 3. bytesRead !== opened.size (short read) triggers SERVICE_FILE_CHANGED and retries.
  {
    let opens = 0;
    const shortReadFs = {
      lstatSync: (...a) => fs.lstatSync(...a),
      realpathSync: (...a) => fs.realpathSync(...a),
      openSync: (...a) => { opens++; return fs.openSync(...a); },
      fstatSync: (...a) => fs.fstatSync(...a),
      readSync: (fd, buf, offset, length, position) => {
        if (opens === 1) {
          if (offset === 0) {
            const half = Math.max(1, Number(payloadBytes) - 4);
            return fs.readSync(fd, buf, offset, half, position);
          }
          return 0; // simulate file truncated mid-read so bytesRead < opened.size
        }
        return fs.readSync(fd, buf, offset, length, position);
      },
      closeSync: (...a) => fs.closeSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
    };
    const res = discoverOpenCodeRegistrations({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile },
      fsImpl: shortReadFs,
    });
    assert.equal(opens, 2, 'bytesRead !== opened.size must trigger SERVICE_FILE_CHANGED retry');
    assert.equal(res.issues.length, 0);
    assert.equal(res.registrations.length, 1);
  }

  // 4. BigInt POSIX safety checks still reject world-writable mode (0o40777n) and wrong uid when stats are BigInt.
  {
    const currentUid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : 1000n;
    const wwBigintFs = {
      lstatSync: target => ({
        dev: 1n,
        ino: target.endsWith('.json') ? 2n : 1n,
        size: payloadBytes,
        mtimeNs: 1000n,
        ctimeNs: 1000n,
        uid: currentUid,
        mode: target.endsWith('.json') ? 0o100644n : 0o40777n,
        isDirectory: () => !target.endsWith('.json'),
        isFile: () => target.endsWith('.json'),
        isSymbolicLink: () => false,
      }),
      realpathSync: p => p,
      openSync: (...a) => fs.openSync(...a),
      fstatSync: (...a) => fs.fstatSync(...a),
      readSync: (...a) => fs.readSync(...a),
      closeSync: (...a) => fs.closeSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
    };
    const res = discoverOpenCodeRegistrations({
      env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: '/var/state/opencode/service.json' },
      platform: 'linux',
      fsImpl: wwBigintFs,
    });
    assert.equal(res.registrations.length, 0);
    assert.equal(res.issues[0]?.reason, 'state_unavailable');
  }
});

test('R9 [C7 P2-6]: requestBounded tags pre-dispatch abort/budget errors with deliveryUnknown=false and cleans up timers/listeners on synchronous req.end throws', async t => {
  // 1. Pre-dispatch cancelled signal attaches deliveryUnknown: false and reason: 'cancelled'.
  {
    const ac = new AbortController();
    ac.abort(new Error('user-cancel'));
    await assert.rejects(
      requestBounded('http://127.0.0.1:4096/api/session/ses_1/prompt', {
        method: 'POST',
        body: '{}',
        signal: ac.signal,
      }),
      err => err.name === 'AbortError' && err.reason === 'cancelled' && err.deliveryUnknown === false,
    );
  }

  // 2. Pre-dispatch expired call deadline attaches deliveryUnknown: false and reason: 'deadline'.
  {
    const expired = startCall({ deadlineMs: 0 });
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      await assert.rejects(
        requestBounded('http://127.0.0.1:4096/api/session/ses_1/prompt', {
          method: 'POST',
          body: '{}',
          signal: expired.signal,
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === false,
      );
    } finally {
      expired.dispose();
    }
  }

  // 3. !(budget >= 1) (timeoutMs <= 0 with healthy signal) attaches deliveryUnknown: false and reason: 'deadline', never touching http.request.
  {
    let fetchCalled = false;
    for (const badTimeout of [0, -10, Number.NaN]) {
      await assert.rejects(
        requestBounded('http://127.0.0.1:4096/api/session/ses_1/prompt', {
          method: 'POST',
          body: '{}',
          timeoutMs: badTimeout,
          fetchImpl: async () => { fetchCalled = true; return { status: 200 }; },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === false,
        `timeoutMs=${String(badTimeout)} must reject pre-dispatch with deliveryUnknown=false & reason=deadline`,
      );
    }
    assert.equal(fetchCalled, false);
  }

  // 4. sendOpenCodePrompt preserves non-delivery (deliveryUnknown: false, reason: 'deadline') when POST requestBounded fails pre-dispatch budget check.
  {
    let postAttempted = false;
    const opencode = {
      url: 'http://127.0.0.1:4351',
      fetch: async (url, { method }) => {
        if (url.endsWith('/api/info')) return Response.json({ version: '2.6.0', pid: process.pid });
        if (method === 'POST') postAttempted = true;
        return Response.json({});
      },
    };
    const stubCall = startCall({ deadlineMs: 10_000 });
    try {
      // Simulate a timeoutMs of 0 reaching POST after /api/info succeeded via mocked timeoutMs:
      let infoCalls = 0;
      const origMin = Math.min;
      const minMock = t.mock.method(Math, 'min', (...args) => {
        // Trigger !(budget >= 1) specifically on the POST requestBounded call after /api/info succeeded.
        if (infoCalls === 1 && args.length === 2 && args[0] === 15_000) return 0;
        return origMin(...args);
      });
      try {
        await assert.rejects(
          sendOpenCodePrompt({
            sessionId: 'ses_budget_pre',
            messageId: 'msg-budget-pre',
            text: 'Never sent',
            signal: stubCall.signal,
            opencode: {
              url: opencode.url,
              fetch: async (url, opts) => {
                if (url.endsWith('/api/info')) {
                  infoCalls++;
                  return Response.json({ version: '2.6.0', pid: process.pid });
                }
                return opencode.fetch(url, opts);
              },
            },
          }),
          err => err.reason === 'deadline' && err.deliveryUnknown === false,
        );
      } finally {
        minMock.mock.restore();
      }
      assert.equal(postAttempted, false);
    } finally {
      stubCall.dispose();
    }
  }

  // 5. Synchronous req.end(bodyBuf) and req.end() throws clean up timeout timer and abort listener via finish().
  {
    for (const [method, body] of [['POST', JSON.stringify({ id: 'msg_1' })], ['GET', undefined]]) {
      let destroyed = false;
      let clearedTimer = false;
      const origClearTimeout = globalThis.clearTimeout;
      const clearMock = t.mock.method(globalThis, 'clearTimeout', id => {
        clearedTimer = true;
        return origClearTimeout(id);
      });
      const reqMock = t.mock.method(http, 'request', () => {
        const req = new EventEmitter();
        req.destroy = () => { destroyed = true; };
        req.end = () => {
          throw Object.assign(new Error(`sync end failure (${method})`), { code: 'ERR_SYNC_END' });
        };
        return req;
      });
      const ac = new AbortController();
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4352/api/test', {
            method,
            ...(body !== undefined ? { body } : {}),
            signal: ac.signal,
            timeoutMs: 5_000,
          }),
          err => method === 'POST'
            ? (err.reason === 'route_unavailable' && err.deliveryUnknown === false)
            : err.code === 'ERR_SYNC_END',
        );
        assert.equal(destroyed, true, `${method}: req.destroy() must run in finish()`);
        assert.equal(clearedTimer, true, `${method}: timeout timer must be cleared in finish()`);
        assert.equal(getEventListeners(ac.signal, 'abort').length, 0, `${method}: abort listener must be removed in finish()`);
      } finally {
        reqMock.mock.restore();
        clearMock.mock.restore();
      }
    }
  }
});

test('R10 [C6 P1-1]: sibling registration sorting aligns mixed-case Windows SERVICE-*.json and prefix-sharing channels deterministically', async t => {
  const stateDir = makeTempDir(t);
  const entries = [
    ['service.json', 4450],
    ['SERVICE-zeta.JSON', 4451],
    ['service-dev.json', 4452],
    ['SERVICE-dev-1.json', 4453],
    ['service-v2.json', 4454],
    ['SERVICE-v2.1.JSON', 4455],
    ['service-Beta.json', 4456],
    ['SERVICE-alpha.json', 4457],
    ['service-default.json', 4458],
  ];
  for (const [name, port] of entries) {
    fs.writeFileSync(
      path.join(stateDir, name),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid }),
      { mode: 0o600 },
    );
  }

  // Verify both sync and async discovery sort identically on Windows (case-insensitive primary, code-unit tie-break)
  // and assign distinct sortKey values for service.json ('') vs service-default.json ('service-default.json').
  const win32 = win32StateDirShim(stateDir);
  for (const discover of [discoverOpenCodeRegistrations, discoverOpenCodeRegistrationsAsync]) {
    const res = await discover({ env: {}, platform: 'win32', opencode: { stateDir: win32.stateDir, fs: win32.fsImpl } });
    assert.equal(res.issues.length, 0);
    assert.deepEqual(
      res.registrations.map(r => [r.channel, r.sortKey]),
      [
        ['default', ''],
        ['alpha', 'service-alpha.json'],
        ['Beta', 'service-Beta.json'],
        ['default', 'service-default.json'],
        ['dev-1', 'service-dev-1.json'],
        ['dev', 'service-dev.json'],
        ['v2.1', 'service-v2.1.json'],
        ['v2', 'service-v2.json'],
        ['zeta', 'service-zeta.json'],
      ],
    );
  }
});

test('R10 [C7 P1-1]: preDispatchStopError preserves BRIDGE_OUTPUT_BUSY / server_busy without mutating signal.reason in place', async t => {
  // 1. Pre-aborted BRIDGE_OUTPUT_BUSY signal (frozen AND non-frozen) preserves server_busy & never mutates signal.reason.
  for (const freeze of [false, true]) {
    for (const includeReason of [true, false]) {
      const busy = Object.assign(
        new Error('The reply stream is busy.'),
        { code: 'BRIDGE_OUTPUT_BUSY', ...(includeReason ? { reason: 'server_busy' } : {}) },
      );
      if (freeze) Object.freeze(busy);
      const ac = new AbortController();
      ac.abort(busy);

      let caught;
      await assert.rejects(
        requestBounded('http://127.0.0.1:4096/api/session/ses_busy/prompt', {
          method: 'POST',
          body: '{}',
          signal: ac.signal,
        }),
        err => { caught = err; return true; },
      );
      assert.ok(caught instanceof Error);
      assert.notEqual(caught, busy, 'must clone BRIDGE_OUTPUT_BUSY rather than mutating shared signal.reason');
      assert.equal(caught.code, 'BRIDGE_OUTPUT_BUSY');
      assert.equal(caught.reason, 'server_busy');
      assert.equal(caught.deliveryUnknown, false);
      assert.equal(caught.message, 'The reply stream is busy.');
      assert.equal(Object.hasOwn(busy, 'deliveryUnknown'), false, 'signal.reason must not be mutated with deliveryUnknown');
      if (includeReason) {
        assert.equal(busy.reason, 'server_busy');
      } else {
        assert.equal(Object.hasOwn(busy, 'reason'), false, 'signal.reason must not be mutated with reason');
      }
    }
  }

  // 2. sendOpenCodePrompt pre-connect failure colliding with a frozen BRIDGE_OUTPUT_BUSY abort preserves server_busy without mutating signal.reason.
  {
    const closed = await startStubServer(t, (_req, res) => { res.writeHead(200); res.end('{}'); });
    const closedPort = closed.port;
    await new Promise(resolve => closed.server.close(resolve));

    const busyReason = Object.freeze(Object.assign(
      new Error('The reply stream is busy.'),
      { reason: 'server_busy', code: 'BRIDGE_OUTPUT_BUSY' },
    ));
    const ac = new AbortController();
    let infoDone = false;
    const origRequest = http.request;
    const reqMock = t.mock.method(http, 'request', (options, cb) => {
      if (options.method === 'GET' && options.path === '/api/info') {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          infoDone = true;
          const socket = { remoteAddress: '127.0.0.1' };
          req.emit('socket', socket);
          const body = JSON.stringify({ version: '2.5.0', pid: process.pid });
          const res = new EventEmitter();
          res.socket = socket;
          res.statusCode = 200;
          res.headers = { 'content-length': String(Buffer.byteLength(body)) };
          res.complete = true;
          res.destroy = () => {};
          cb(res);
          queueMicrotask(() => {
            res.emit('data', Buffer.from(body));
            res.emit('end');
          });
        };
        return req;
      }
      // Abort with frozen BRIDGE_OUTPUT_BUSY right as POST hits pre-connect ECONNREFUSED.
      const req = origRequest(options, cb);
      req.once('error', () => { ac.abort(busyReason); });
      return req;
    });
    try {
      let caught;
      await assert.rejects(
        sendOpenCodePrompt({
          sessionId: 'ses_busy_pre',
          messageId: 'msg-busy-pre',
          text: 'Never sent',
          signal: ac.signal,
          opencode: { url: `http://127.0.0.1:${closedPort}` },
        }),
        err => { caught = err; return true; },
      );
      assert.equal(infoDone, true);
      assert.ok(caught instanceof Error);
      assert.notEqual(caught, busyReason);
      assert.equal(caught.code, 'BRIDGE_OUTPUT_BUSY');
      assert.equal(caught.reason, 'server_busy');
      assert.equal(caught.deliveryUnknown, false);
      assert.equal(Object.hasOwn(busyReason, 'deliveryUnknown'), false);
    } finally {
      reqMock.mock.restore();
    }
  }
});

test('R10 [C7 P1-2]: readServiceRegistrationOnce opens with O_NONBLOCK and fails closed immediately if a FIFO is swapped before openSync', async t => {
  const stateDir = makeTempDir(t);
  const serviceFile = path.join(stateDir, 'service.json');
  fs.writeFileSync(serviceFile, JSON.stringify({ url: 'http://127.0.0.1:4096', pid: process.pid }), { mode: 0o600 });

  const expectedFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  // 1. Verify exact openSync flags on normal read (both sync and async discovery).
  for (const discover of [discoverOpenCodeRegistrations, discoverOpenCodeRegistrationsAsync]) {
    const seenFlags = [];
    const spyingFs = {
      lstatSync: (...a) => fs.lstatSync(...a),
      realpathSync: (...a) => fs.realpathSync(...a),
      fstatSync: (...a) => fs.fstatSync(...a),
      readSync: (...a) => fs.readSync(...a),
      closeSync: (...a) => fs.closeSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
      openSync: (target, flags, ...rest) => {
        seenFlags.push(flags);
        return fs.openSync(target, flags, ...rest);
      },
    };
    const res = await discover({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile }, fsImpl: spyingFs });
    assert.equal(res.issues.length, 0);
    assert.equal(res.registrations.length, 1);
    assert.deepEqual(seenFlags, [expectedFlags]);
    if (fs.constants.O_NONBLOCK) {
      assert.notEqual(seenFlags[0] & fs.constants.O_NONBLOCK, 0, 'O_NONBLOCK bit must be set on POSIX');
    }
  }

  // 2. FIFO swapped between lstatSync and openSync fails closed immediately without hanging or retrying, and closes fd.
  for (const discover of [discoverOpenCodeRegistrations, discoverOpenCodeRegistrationsAsync]) {
    let opens = 0;
    let closes = 0;
    const fifoFs = {
      lstatSync: (...a) => fs.lstatSync(...a),
      realpathSync: (...a) => fs.realpathSync(...a),
      readdirSync: (...a) => fs.readdirSync(...a),
      readSync: () => { throw new Error('must never read from a FIFO'); },
      openSync: (_target, flags) => {
        opens++;
        assert.equal(flags, expectedFlags);
        return 777;
      },
      fstatSync: fd => {
        assert.equal(fd, 777);
        return {
          dev: 1n,
          ino: 99n,
          size: 0n,
          mtimeNs: 1n,
          ctimeNs: 1n,
          isFile: () => false,
          isFIFO: () => true,
          isSymbolicLink: () => false,
        };
      },
      closeSync: fd => {
        assert.equal(fd, 777);
        closes++;
      },
    };
    const res = await discover({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile }, fsImpl: fifoFs });
    assert.equal(opens, 1, 'FIFO swap must fail closed immediately without retrying');
    assert.equal(closes, 1, 'opened FIFO descriptor must be closed in finally');
    assert.equal(res.registrations.length, 0);
    assert.equal(res.issues[0]?.reason, 'state_unavailable');
  }
});

test('R11 [C7 P2-1]: pre-connect aborts/errors/timeouts on mutating requestBounded preserve server_busy/deadline/cancelled with deliveryUnknown=false while post-connect aborts remain delivery_unconfirmed', async t => {
  // 1. Pre-connect onAbort during pending POST preserves server_busy, deadline, and cancelled (never rewritten to route_unavailable).
  {
    const makePendingHttpMock = () => t.mock.method(http, 'request', () => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {};
      return req;
    });

    // (a) Frozen BRIDGE_OUTPUT_BUSY abort while POST connect is pending.
    {
      const reqMock = makePendingHttpMock();
      const busyReason = Object.freeze(Object.assign(
        new Error('The reply stream is busy.'),
        { code: 'BRIDGE_OUTPUT_BUSY', reason: 'server_busy' },
      ));
      const ac = new AbortController();
      const trigger = setTimeout(() => ac.abort(busyReason), 20);
      try {
        let caught;
        await assert.rejects(
          requestBounded('http://127.0.0.1:4361/api/session/ses_pre/prompt', {
            method: 'POST',
            body: '{}',
            signal: ac.signal,
            timeoutMs: 5_000,
          }),
          err => { caught = err; return true; },
        );
        assert.notEqual(caught, busyReason);
        assert.equal(caught.code, 'BRIDGE_OUTPUT_BUSY');
        assert.equal(caught.reason, 'server_busy');
        assert.equal(caught.deliveryUnknown, false);
        assert.equal(Object.hasOwn(busyReason, 'deliveryUnknown'), false);
      } finally {
        clearTimeout(trigger);
        reqMock.mock.restore();
      }
    }

    // (b) Call deadline (BRIDGE_DEADLINE) firing while POST connect is pending.
    {
      const reqMock = makePendingHttpMock();
      const call = startCall({ deadlineMs: 40 });
      const keepAlive = setTimeout(() => {}, 2_000);
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4362/api/session/ses_pre/prompt', {
            method: 'POST',
            body: '{}',
            signal: call.signal,
            timeoutMs: 5_000,
          }),
          err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === false,
        );
      } finally {
        clearTimeout(keepAlive);
        call.dispose();
        reqMock.mock.restore();
      }
    }

    // (c) User cancel (AbortError) firing while POST connect is pending.
    {
      const reqMock = makePendingHttpMock();
      const ac = new AbortController();
      const trigger = setTimeout(() => ac.abort(new Error('user-cancel')), 20);
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4363/api/session/ses_pre/prompt', {
            method: 'POST',
            body: '{}',
            signal: ac.signal,
            timeoutMs: 5_000,
          }),
          err => err.name === 'AbortError' && err.reason === 'cancelled' && err.deliveryUnknown === false,
        );
      } finally {
        clearTimeout(trigger);
        reqMock.mock.restore();
      }
    }
  }

  // 2. Pre-connect req.on('error') when signal is already aborted preserves true stop reason/code and deliveryUnknown=false.
  {
    for (const [label, makeAbort] of [
      ['server_busy', () => {
        const reason = Object.freeze(Object.assign(new Error('Busy'), { code: 'BRIDGE_OUTPUT_BUSY', reason: 'server_busy' }));
        return { reason, check: err => err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy' && err.deliveryUnknown === false };
      }],
      ['cancelled', () => ({
        reason: new Error('cancel'),
        check: err => err.name === 'AbortError' && err.reason === 'cancelled' && err.deliveryUnknown === false,
      })],
    ]) {
      const { reason, check } = makeAbort();
      const ac = new AbortController();
      let reqInstance;
      // Add an abort listener BEFORE requestBounded's listener so req emits 'error' while signal.aborted is true before onAbort runs.
      ac.signal.addEventListener('abort', () => {
        reqInstance?.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      }, { once: true });
      const reqMock = t.mock.method(http, 'request', () => {
        reqInstance = new EventEmitter();
        reqInstance.destroy = () => {};
        reqInstance.end = () => {
          queueMicrotask(() => ac.abort(reason));
        };
        return reqInstance;
      });
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4364/api/session/ses_pre/prompt', {
            method: 'POST',
            body: '{}',
            signal: ac.signal,
            timeoutMs: 5_000,
          }),
          check,
          `pre-connect req.on('error') with aborted signal (${label}) must preserve true stop error`,
        );
      } finally {
        reqMock.mock.restore();
      }
    }
  }

  // 3. Pre-connect timer firing when signal is already aborted preserves true stop reason/code and deliveryUnknown=false.
  {
    const busyReason = Object.freeze(Object.assign(new Error('Busy'), { code: 'BRIDGE_OUTPUT_BUSY', reason: 'server_busy' }));
    const fakeSignal = {
      aborted: false,
      reason: undefined,
      addEventListener() {},
      removeEventListener() {},
    };
    const origSetTimeout = globalThis.setTimeout;
    const reqMock = t.mock.method(http, 'request', () => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        fakeSignal.aborted = true;
        fakeSignal.reason = busyReason;
      };
      return req;
    });
    const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => origSetTimeout(fn, Math.min(ms, 20), ...args));
    const keepAlive = origSetTimeout(() => {}, 2_000);
    try {
      await assert.rejects(
        requestBounded('http://127.0.0.1:4365/api/session/ses_pre/prompt', {
          method: 'POST',
          body: '{}',
          signal: fakeSignal,
          timeoutMs: 25,
        }),
        err => err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy' && err.deliveryUnknown === false,
      );
    } finally {
      clearTimeout(keepAlive);
      timerMock.mock.restore();
      reqMock.mock.restore();
    }
  }

  // 4. End-to-end sendOpenCodePrompt: pre-connect abort preserves server_busy (deliveryUnknown=false); post-connect abort remains delivery_unconfirmed (deliveryUnknown=true).
  {
    const busyReason = Object.freeze(Object.assign(new Error('Busy'), { code: 'BRIDGE_OUTPUT_BUSY', reason: 'server_busy' }));
    for (const connectedPost of [false, true]) {
      const ac = new AbortController();
      const reqMock = t.mock.method(http, 'request', (options, cb) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          if (options.method === 'GET' && options.path === '/api/info') {
            const socket = { remoteAddress: '127.0.0.1' };
            req.emit('socket', socket);
            const body = JSON.stringify({ version: '2.5.0', pid: process.pid });
            const res = new EventEmitter();
            res.socket = socket;
            res.statusCode = 200;
            res.headers = { 'content-length': String(Buffer.byteLength(body)) };
            res.complete = true;
            res.destroy = () => {};
            cb(res);
            queueMicrotask(() => {
              res.emit('data', Buffer.from(body));
              res.emit('end');
            });
            return;
          }
          if (connectedPost) {
            req.emit('socket', { remoteAddress: '127.0.0.1' });
          }
          queueMicrotask(() => ac.abort(busyReason));
        };
        return req;
      });
      try {
        await assert.rejects(
          sendOpenCodePrompt({
            sessionId: 'ses_pre_post',
            messageId: `msg-pre-post-${connectedPost}`,
            text: 'Check connect boundary',
            signal: ac.signal,
            opencode: { url: 'http://127.0.0.1:4366' },
          }),
          err => connectedPost
            ? (err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true)
            : (err.code === 'BRIDGE_OUTPUT_BUSY' && err.reason === 'server_busy' && err.deliveryUnknown === false),
        );
      } finally {
        reqMock.mock.restore();
      }
    }
  }
});

test('R12 [C6 P1-1]: requestBounded skips competing local timer when call deadline binds, uses Math.ceil for local timeout, and prefers BRIDGE_DEADLINE when remainingMs <= 0', async t => {
  // 1. When signal call deadline binds (remainingMs <= timeoutMs), no competing local setTimeout is armed (node:http and fetchImpl).
  {
    const origSetTimeout = globalThis.setTimeout;
    const makePendingHttpMock = () => t.mock.method(http, 'request', () => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {};
      return req;
    });

    // (a) node:http path
    {
      const reqMock = makePendingHttpMock();
      const call = startCall({ deadlineMs: 40 });
      const keepAlive = origSetTimeout(() => {}, 2_000);
      let localTimersArmed = 0;
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        localTimersArmed++;
        return origSetTimeout(fn, ms, ...args);
      });
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4371/api/session/ses_bind/prompt', {
            method: 'POST',
            body: '{}',
            signal: call.signal,
            timeoutMs: 5_000,
          }),
          err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === false,
        );
        assert.equal(localTimersArmed, 0, 'node:http must not arm a competing local timer when call deadline binds');
        assert.equal(getEventListeners(call.signal, 'abort').length, 0);
      } finally {
        timerMock.mock.restore();
        clearTimeout(keepAlive);
        call.dispose();
        reqMock.mock.restore();
      }
    }

    // (b) fetchImpl path
    {
      const call = startCall({ deadlineMs: 40 });
      const keepAlive = origSetTimeout(() => {}, 2_000);
      let localTimersArmed = 0;
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        localTimersArmed++;
        return origSetTimeout(fn, ms, ...args);
      });
      const pendingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4372/api/info', {
            method: 'GET',
            signal: call.signal,
            timeoutMs: 5_000,
            fetchImpl: pendingFetch,
          }),
          err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
        assert.equal(localTimersArmed, 0, 'fetchImpl must not arm a competing local timer when call deadline binds');
        assert.equal(getEventListeners(call.signal, 'abort').length, 0);
      } finally {
        timerMock.mock.restore();
        clearTimeout(keepAlive);
        call.dispose();
      }
    }
  }

  // 2. When local timeout binds (!deadlineBinds), setTimeout uses Math.max(1, Math.ceil(timeoutMs)) rather than truncating floats.
  {
    const origSetTimeout = globalThis.setTimeout;

    // (a) node:http path
    {
      const armedDelays = [];
      const reqMock = t.mock.method(http, 'request', () => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {};
        return req;
      });
      const keepAlive = origSetTimeout(() => {}, 2_000);
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        armedDelays.push(ms);
        return origSetTimeout(fn, ms, ...args);
      });
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4373/api/info', {
            method: 'GET',
            timeoutMs: 25.2,
          }),
          err => err.code === 'OPENCODE_TIMEOUT',
        );
        assert.deepEqual(armedDelays, [26], 'node:http local timeout must ceil fractional timeoutMs');
      } finally {
        timerMock.mock.restore();
        clearTimeout(keepAlive);
        reqMock.mock.restore();
      }
    }

    // (b) fetchImpl path
    {
      const armedDelays = [];
      const keepAlive = origSetTimeout(() => {}, 2_000);
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        armedDelays.push(ms);
        return origSetTimeout(fn, ms, ...args);
      });
      const pendingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4374/api/info', {
            method: 'GET',
            timeoutMs: 25.2,
            fetchImpl: pendingFetch,
          }),
          err => err.code === 'OPENCODE_TIMEOUT',
        );
        assert.deepEqual(armedDelays, [26], 'fetchImpl local timeout must ceil fractional timeoutMs');
      } finally {
        timerMock.mock.restore();
        clearTimeout(keepAlive);
      }
    }
  }

  // 3. When local timer fires after monotonic call deadline expired (remainingMs <= 0) before startCall aborts signal, BRIDGE_DEADLINE wins.
  {
    const origSetTimeout = globalThis.setTimeout;
    const baseNow = performance.now();

    // (a) node:http pre-connect POST
    {
      let fakeNow = baseNow;
      const nowMock = t.mock.method(performance, 'now', () => fakeNow);
      const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
      const keepAlive = origSetTimeout(() => {}, 2_000);
      const reqMock = t.mock.method(http, 'request', () => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {};
        return req;
      });
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => origSetTimeout(() => {
        fakeNow += 600;
        fn(...args);
      }, Math.min(ms, 15)));
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4375/api/session/ses_stall/prompt', {
            method: 'POST',
            body: '{}',
            signal: call.signal,
            timeoutMs: 20,
          }),
          err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline' && err.deliveryUnknown === false,
        );
        assert.equal(call.signal.aborted, false, 'deadline classification must not depend on startCall timer having already run');
      } finally {
        timerMock.mock.restore();
        reqMock.mock.restore();
        clearTimeout(keepAlive);
        call.dispose();
        nowMock.mock.restore();
      }
    }

    // (b) fetchImpl GET
    {
      let fakeNow = baseNow;
      const nowMock = t.mock.method(performance, 'now', () => fakeNow);
      const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
      const keepAlive = origSetTimeout(() => {}, 2_000);
      const pendingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => origSetTimeout(() => {
        fakeNow += 600;
        fn(...args);
      }, Math.min(ms, 15)));
      try {
        await assert.rejects(
          requestBounded('http://127.0.0.1:4376/api/info', {
            method: 'GET',
            signal: call.signal,
            timeoutMs: 20,
            fetchImpl: pendingFetch,
          }),
          err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        );
        assert.equal(call.signal.aborted, false, 'fetchImpl deadline classification must win even before signal.aborted flips');
      } finally {
        timerMock.mock.restore();
        clearTimeout(keepAlive);
        call.dispose();
        nowMock.mock.restore();
      }
    }
  }
});

test('R12 [C6 P2-1]: resolveLiveOpenCodeService fails fast with serviceChanged on disk PID mismatch without probing restarted process', async t => {
  const stateDir = makeTempDir(t);
  const serviceFile = path.join(stateDir, 'service.json');
  fs.writeFileSync(
    serviceFile,
    JSON.stringify({ url: 'http://127.0.0.1:4391', pid: 22222, version: '2.6.0' }),
    { mode: 0o600 },
  );

  // 1. Both dead and live restarted PIDs on the same port skip probeOneRegistration completely and fail fast with serviceChanged: true.
  for (const restartedAlive of [false, true]) {
    let fetchCalls = 0;
    let isAliveCalls = 0;
    await assert.rejects(
      resolveLiveOpenCodeService({
        env: {},
        opencode: {
          stateDir,
          fetch: async () => {
            fetchCalls++;
            return new Response('restarting', { status: 503 });
          },
          isAlive: () => {
            isAliveCalls++;
            return restartedAlive;
          },
        },
        expectedService: {
          origin: 'http://127.0.0.1:4391',
          source: 'disk',
          channel: 'default',
          sortKey: '',
          pid: 11111,
          version: '2.6.0',
        },
      }),
      err => err.reason === 'route_unverified' && err.deliveryUnknown === false && err.serviceChanged === true,
      `restartedAlive=${restartedAlive}: mismatched disk PID must fail fast with serviceChanged=true`,
    );
    assert.equal(fetchCalls, 0, `restartedAlive=${restartedAlive}: must not send HTTP probe to restarted PID`);
    assert.equal(isAliveCalls, 0, `restartedAlive=${restartedAlive}: must skip registration before liveness probe`);
  }

  // 2. Env URL override (reg.pid === undefined) still probes /api/info and detects restarted PID post-probe.
  {
    let fetchCalls = 0;
    await assert.rejects(
      resolveLiveOpenCodeService({
        env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:4392' },
        fetchImpl: async () => {
          fetchCalls++;
          return Response.json({ version: '2.6.0', pid: 22222 });
        },
        expectedService: {
          origin: 'http://127.0.0.1:4392',
          source: 'env',
          channel: 'override',
          pid: 11111,
          version: '2.6.0',
        },
      }),
      err => err.reason === 'route_unverified' && err.deliveryUnknown === false && err.serviceChanged === true,
    );
    assert.equal(fetchCalls, 1, 'env URL without reg.pid must still verify PID via /api/info');
  }
});

test('R13 [C6 P1-1]: isStopError and sub-millisecond remaining call deadline propagate BRIDGE_DEADLINE in probeOneRegistration and resolveLiveOpenCodeService', async t => {
  // 1. Direct isStopError classification check.
  assert.equal(isStopError(new CallDeadlineError()), true);
  assert.equal(isStopError(Object.assign(new Error('busy'), { code: 'BRIDGE_OUTPUT_BUSY' })), true);
  assert.equal(isStopError(Object.assign(new Error('attempt'), { code: 'ATTEMPT_TIMEOUT' })), true);
  assert.equal(isStopError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(isStopError(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), true);
  assert.equal(isStopError(Object.assign(new Error('timeout'), { code: 'OPENCODE_TIMEOUT' })), false);
  assert.equal(isStopError(Object.assign(new Error('offline'), { reason: 'route_unavailable' })), false);
  assert.equal(isStopError(null), false);

  const stateDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(stateDir, 'service.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4393', pid: process.pid, version: '2.6.0' }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(stateDir, 'service-beta.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4394', pid: process.pid, version: '2.6.0' }),
    { mode: 0o600 },
  );

  // 2. When 0 < remainingMs(signal) < 1 (signal not yet aborted), probeOpenCodeService and resolveLiveOpenCodeService
  //    rethrow BRIDGE_DEADLINE from probeOneRegistration instead of swallowing it as route_unavailable.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    try {
      fakeNow = baseNow + 499.6;
      assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
      assert.equal(call.signal.aborted, false);

      let fetchCalls = 0;
      const opencode = {
        stateDir,
        fetch: async () => {
          fetchCalls++;
          return Response.json({ pid: process.pid, version: '2.6.0' });
        },
      };

      await assert.rejects(
        probeOpenCodeService({ env: {}, signal: call.signal, opencode }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'probeOpenCodeService must propagate sub-ms BRIDGE_DEADLINE rather than returning route_unavailable',
      );
      await assert.rejects(
        resolveLiveOpenCodeService({ env: {}, signal: call.signal, opencode }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
        'resolveLiveOpenCodeService must propagate sub-ms BRIDGE_DEADLINE rather than throwing route_unavailable',
      );
      assert.equal(fetchCalls, 0, 'sub-ms remaining deadline must fail before dispatching /api/info');
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }

  // 3. When readSession hits a sub-ms BRIDGE_DEADLINE (0 < remainingMs < 1, !signal.aborted),
  //    resolveLiveOpenCodeService rethrows immediately without probing channel 2.
  {
    const baseNow = performance.now();
    let fakeNow = baseNow;
    const nowMock = t.mock.method(performance, 'now', () => fakeNow);
    const call = startCall({ deadlineMs: 500, startedAt: fakeNow });
    const probedPorts = [];
    try {
      await assert.rejects(
        resolveLiveOpenCodeService({
          env: {},
          signal: call.signal,
          opencode: {
            stateDir,
            fetch: async url => {
              probedPorts.push(new URL(url).port);
              return Response.json({ pid: process.pid, version: '2.6.0' });
            },
          },
          readSession: async service => {
            fakeNow = baseNow + 499.6;
            assert.ok(remainingMs(call.signal) > 0 && remainingMs(call.signal) < 1);
            assert.equal(call.signal.aborted, false);
            return requestBounded(`${service.origin}/api/session/ses_subms`, {
              method: 'GET',
              signal: call.signal,
              fetchImpl: async () => Response.json({ data: { id: 'ses_subms' } }),
            });
          },
        }),
        err => err.code === 'BRIDGE_DEADLINE' && err.reason === 'deadline',
      );
      assert.deepEqual(probedPorts, ['4393'], 'must rethrow sub-ms BRIDGE_DEADLINE without falling through to sibling channel');
    } finally {
      call.dispose();
      nowMock.mock.restore();
    }
  }
});

test('R13 [C6 P2-1]: unrelated corrupt sibling service-*.json never hijacks pinned expectedService restarts or errors into state_unavailable', async t => {
  const stateDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(stateDir, 'service.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4395', pid: 22222, version: '2.6.0' }),
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(stateDir, 'service-beta.json'), '{corrupt-beta', { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'service-default.json'), '{corrupt-default-sibling', { mode: 0o600 });

  // Verify issue tagging uses a non-enumerable Symbol (zero leakage in keys/JSON).
  const discovered = discoverOpenCodeRegistrations({ env: {}, opencode: { stateDir } });
  assert.equal(discovered.issues.length, 2);
  for (const issue of discovered.issues) {
    assert.deepEqual(Object.keys(issue), ['reason']);
    assert.doesNotMatch(JSON.stringify(issue), /service-beta|service-default|sortKey/);
  }

  // 1. Pinned restart on service.json (PID 11111 -> 22222) still fails fast with serviceChanged: true
  //    despite corrupt service-beta.json AND corrupt service-default.json (same channel name, distinct sortKey).
  await assert.rejects(
    resolveLiveOpenCodeService({
      env: {},
      opencode: {
        stateDir,
        fetch: async () => Response.json({ pid: 22222, version: '2.6.0' }),
        isAlive: () => true,
      },
      expectedService: {
        origin: 'http://127.0.0.1:4395',
        source: 'disk',
        channel: 'default',
        sortKey: '',
        pid: 11111,
        version: '2.6.0',
      },
    }),
    err => err.reason === 'route_unverified' && err.serviceChanged === true && err.deliveryUnknown === false,
  );

  // 2. Pinned live-channel error (503) on service.json preserves route_unavailable (not hijacked to state_unavailable).
  await assert.rejects(
    resolveLiveOpenCodeService({
      env: {},
      opencode: {
        stateDir,
        fetch: async () => new Response('starting', { status: 503 }),
        isAlive: () => true,
      },
      expectedService: {
        origin: 'http://127.0.0.1:4395',
        source: 'disk',
        channel: 'default',
        sortKey: '',
        pid: 22222,
        version: '2.6.0',
      },
    }),
    err => err.reason === 'route_unavailable' && err.liveServiceError === true,
  );

  // 3. When the pinned channel's OWN file is corrupt (beta or service-default.json), state_unavailable IS reported.
  for (const expectedService of [
    { origin: 'http://127.0.0.1:4396', source: 'disk', channel: 'beta', sortKey: 'service-beta.json', pid: 33333, version: '2.6.0' },
    { origin: 'http://127.0.0.1:4397', source: 'disk', channel: 'default', sortKey: 'service-default.json', pid: 44444, version: '2.6.0' },
  ]) {
    await assert.rejects(
      resolveLiveOpenCodeService({
        env: {},
        opencode: { stateDir, isAlive: () => true },
        expectedService,
      }),
      err => err.reason === 'state_unavailable',
      `corrupt pinned file ${expectedService.sortKey} must still report state_unavailable`,
    );
  }

  // 4. Directory-level (untagged) issues still report state_unavailable even when expectedService is pinned.
  await assert.rejects(
    resolveLiveOpenCodeService({
      env: {},
      opencode: { stateDir },
      fsImpl: {
        ...fs,
        readdirSync: () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        },
      },
      expectedService: {
        origin: 'http://127.0.0.1:4395',
        source: 'disk',
        channel: 'default',
        sortKey: '',
        pid: 22222,
        version: '2.6.0',
      },
    }),
    err => err.reason === 'state_unavailable',
  );
});
