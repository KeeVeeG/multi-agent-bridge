import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveCodexExecutable } from '../lib/providers/codex/binary.mjs';

const VENDOR = path.join('node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64',
  'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
const filesOnly = known => candidate => known.includes(candidate);
const windowsOnly = { skip: process.platform !== 'win32' && 'Windows Codex executable and package-manager shim layout.' };

test('an existing override wins and a missing override yields null without falling back', () => {
  const override = path.join(os.tmpdir(), 'tools', 'codex.exe');
  const bin = path.join(os.tmpdir(), 'bin');
  const found = resolveCodexExecutable({ env: { MULTI_AGENT_BRIDGE_CODEX_BIN: override, PATH: bin },
    exists: filesOnly([override, path.join(bin, 'codex.exe')]) });
  assert.equal(found, override);
  assert.equal(resolveCodexExecutable({ env: { MULTI_AGENT_BRIDGE_CODEX_BIN: override, PATH: bin },
    exists: filesOnly([path.join(bin, 'codex.exe')]) }), null);
});

test('a native codex.exe on PATH is used directly', windowsOnly, () => {
  const direct = path.join('C:\\bin', 'codex.exe');
  assert.equal(resolveCodexExecutable({ env: { PATH: 'C:\\other;C:\\bin' }, exists: filesOnly([direct]) }), direct);
});

test('an npm codex.cmd shim resolves to the vendored native executable beside it', windowsOnly, () => {
  const dir = 'C:\\npm';
  const vendored = path.join(dir, VENDOR);
  assert.equal(resolveCodexExecutable({ env: { PATH: dir }, exists: filesOnly([path.join(dir, 'codex.cmd'), vendored]) }), vendored);
  assert.equal(resolveCodexExecutable({ env: { PATH: dir }, exists: filesOnly([path.join(dir, 'codex.cmd')]) }), null);
});

test('nothing on PATH yields null and the Path spelling is honored', () => {
  assert.equal(resolveCodexExecutable({ env: { PATH: '' }, exists: () => false }), null);
  const bin = path.join(os.tmpdir(), 'bin');
  const direct = path.join(bin, 'codex.exe');
  assert.equal(resolveCodexExecutable({ env: { Path: bin }, exists: filesOnly([direct]) }), direct);
});

// Shim shapes from the generators: npm's cmd-shim (%dp0%), pnpm's @zkochan/cmd-shim (%~dp0 or an absolute target), Volta's `volta run`.
const npmShim = target => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${target}" %*\r\n`;
const pnpmShim = target => `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "${target}" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "${target}" %*\r\n)\r\n`;
const voltaShim = '@echo off\r\nvolta run %~n0 %*\r\n';
const X64 = ['codex-win32-x64', 'x86_64-pc-windows-msvc'];
const ARM64 = ['codex-win32-arm64', 'aarch64-pc-windows-msvc'];
const vendoredIn = (directory, [name, triple]) => path.join(directory, 'node_modules', '@openai', name, 'vendor', triple, 'bin', 'codex.exe');
const shimOnly = (directory, text, ...files) => ({ env: { PATH: directory }, exists: filesOnly([path.join(directory, 'codex.cmd'), ...files]),
  read: file => { assert.equal(file, path.join(directory, 'codex.cmd')); return text; } });

test('an npm shim resolves the Windows ARM64 platform package, preferring the running architecture', windowsOnly, () => {
  const dir = 'C:\\npm';
  const nested = path.join(dir, 'node_modules', '@openai', 'codex');
  const text = npmShim('%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js');
  const arm64 = vendoredIn(nested, ARM64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text, arm64), arch: 'arm64' }), arm64);
  // npm on an ARM64 machine with an emulated x64 Node installs the x64 package, and an x64 process may see only arm64.
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text, arm64), arch: 'x64' }), arm64);
  const x64 = vendoredIn(nested, X64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text, arm64, x64), arch: 'arm64' }), arm64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text, arm64, x64), arch: 'x64' }), x64);
  const hoisted = vendoredIn(dir, ARM64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text, hoisted), arch: 'arm64' }), hoisted, 'a hoisted platform package is found like Node would');
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, text), arch: 'arm64' }), null);
});

test('a pnpm shim is followed through its junction to the platform package beside the real package', windowsOnly, () => {
  const dir = 'C:\\pnpm';
  const linked = path.join(dir, 'global', '5', 'node_modules', '@openai', 'codex');
  const store = path.join(dir, 'global', '5', '.pnpm', '@openai+codex@0.162.1', 'node_modules', '@openai');
  const exe = path.join(store, 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  const realpath = file => file === linked ? path.join(store, 'codex') : file;
  const relative = pnpmShim('%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, relative, exe), realpath, arch: 'x64' }), exe);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, relative, exe), realpath: file => file, arch: 'x64' }), null,
    'without resolving the link the platform package is not beside the package');
  const absolute = pnpmShim(`${linked}\\bin\\codex.js`);
  assert.equal(resolveCodexExecutable({ ...shimOnly(dir, absolute, exe), realpath, arch: 'x64' }), exe);
  const upward = pnpmShim('%~dp0\\..\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(resolveCodexExecutable({ ...shimOnly(path.join(dir, 'bin'), upward, exe), realpath, arch: 'x64' }), exe);
});

test('a Volta shim resolves the package image under its home, and only from a bin directory', windowsOnly, () => {
  const home = 'C:\\Volta';
  const image = path.join(home, 'tools', 'image', 'packages', '@openai', 'codex');
  const exe = vendoredIn(path.join(image, 'node_modules', '@openai', 'codex'), X64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(path.join(home, 'bin'), voltaShim, exe), arch: 'x64' }), exe);
  const pnpmImage = vendoredIn(path.join(image, '5', 'node_modules', '@openai', 'codex'), ARM64);
  assert.equal(resolveCodexExecutable({ ...shimOnly(path.join(home, 'bin'), voltaShim, pnpmImage), arch: 'arm64' }), pnpmImage);
  assert.equal(resolveCodexExecutable({ ...shimOnly(path.join(home, 'scripts'), voltaShim, exe), arch: 'x64' }), null);
});

test('a shim that names no codex launcher, or a package without a platform package, resolves to null', windowsOnly, () => {
  const dir = 'C:\\tools';
  assert.equal(resolveCodexExecutable(shimOnly(dir, '@echo off\r\n"%~dp0\\other.exe" %*\r\n')), null);
  assert.equal(resolveCodexExecutable(shimOnly(dir, npmShim('%dp0%\\node_modules\\other\\bin\\other.js'))), null);
  assert.equal(resolveCodexExecutable({ env: { PATH: dir }, exists: filesOnly([path.join(dir, 'codex.cmd')]),
    read: () => { throw new Error('unreadable'); } }), null);
});

test('a pnpm-style layout on disk resolves through real junctions with the default file access', windowsOnly, t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-binary-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shims = path.join(root, 'pnpm');
  const virtual = path.join(shims, 'global', '5', '.pnpm');
  const store = path.join(virtual, '@openai+codex@1.0.0', 'node_modules', '@openai');
  const platformStore = path.join(virtual, '@openai+codex@1.0.0-win32-x64', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(path.join(store, 'codex', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(store, 'codex', 'bin', 'codex.js'), '');
  fs.mkdirSync(path.join(platformStore, 'vendor', X64[1], 'bin'), { recursive: true });
  fs.writeFileSync(path.join(platformStore, 'vendor', X64[1], 'bin', 'codex.exe'), '');
  fs.symlinkSync(platformStore, path.join(store, 'codex-win32-x64'), 'junction');
  fs.mkdirSync(path.join(shims, 'global', '5', 'node_modules', '@openai'), { recursive: true });
  fs.symlinkSync(path.join(store, 'codex'), path.join(shims, 'global', '5', 'node_modules', '@openai', 'codex'), 'junction');
  fs.writeFileSync(path.join(shims, 'codex.cmd'), pnpmShim('%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js'));
  const exe = path.join(store, 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  assert.equal(resolveCodexExecutable({ env: { PATH: shims }, arch: 'x64' }), exe);
  assert.equal(resolveCodexExecutable({ env: { PATH: shims }, arch: 'arm64' }), exe);
});

test('Windows falls back to LOCALAPPDATA Programs\\OpenAI\\Codex\\bin\\codex.exe when PATH is trimmed, without bypassing a broken override', () => {
  const localAppData = 'C:\\Users\\Alice\\AppData\\Local';
  const expected = path.win32.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');

  // Empty/trimmed PATH resolves default Windows OpenAI Codex install location (both LOCALAPPDATA and mixed-case LocalAppData).
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: localAppData },
      exists: filesOnly([expected]),
      platform: 'win32',
    }),
    expected,
  );
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LocalAppData: localAppData },
      exists: filesOnly([expected]),
      platform: 'win32',
    }),
    expected,
  );

  // Broken MULTI_AGENT_BRIDGE_CODEX_BIN still returns null without falling back to LOCALAPPDATA.
  assert.equal(
    resolveCodexExecutable({
      env: { MULTI_AGENT_BRIDGE_CODEX_BIN: 'C:\\missing\\codex.exe', PATH: '', LOCALAPPDATA: localAppData },
      exists: filesOnly([expected]),
      platform: 'win32',
    }),
    null,
  );

  // UNC or relative LOCALAPPDATA is rejected.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: '\\\\evil\\share' },
      exists: () => true,
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: 'relative\\local' },
      exists: () => true,
      platform: 'win32',
    }),
    null,
  );

  // Non-Windows platforms ignore LOCALAPPDATA fallback.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      exists: filesOnly([expected]),
      platform: 'darwin',
    }),
    null,
  );

  // Explicit later-casing overrides (e.g. `{ ...process.env, LOCALAPPDATA: '' }`) take precedence over mixed-case keys.
  assert.equal(
    resolveCodexExecutable({
      env: { Path: path.win32.dirname(expected), PATH: '', LocalAppData: localAppData, LOCALAPPDATA: '' },
      exists: filesOnly([expected]),
      platform: 'win32',
    }),
    null,
  );
});

test('R1-10: Windows PATH quoting, case-insensitive env overrides, MSIX fallback, %APPDATA%\\npm lookup, and platform delimiter', () => {
  const localAppData = 'C:\\Users\\Alice\\AppData\\Local';
  const appData = 'C:\\Users\\Alice\\AppData\\Roaming';
  const quotedDir = 'C:\\Program Files\\OpenAI\\Codex\\bin';
  const quotedExe = path.win32.join(quotedDir, 'codex.exe');

  // 1. Trimmed and quoted Windows PATH segments resolve codex.exe even when platform: 'win32' is passed explicitly.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: ` "C:\\Empty" ; "${quotedDir}" ; C:\\Windows ` },
      exists: filesOnly([quotedExe]),
      platform: 'win32',
    }),
    quotedExe,
  );

  // 2. Last-key case-insensitive lookup on win32 for MULTI_AGENT_BRIDGE_CODEX_BIN.
  const overrideExe = 'C:\\Tools\\Codex\\codex.exe';
  assert.equal(
    resolveCodexExecutable({
      env: { multi_agent_bridge_codex_bin: overrideExe, PATH: '' },
      exists: filesOnly([overrideExe]),
      platform: 'win32',
    }),
    overrideExe,
  );
  assert.equal(
    resolveCodexExecutable({
      env: { multi_agent_bridge_codex_bin: 'C:\\missing\\codex.exe', MULTI_AGENT_BRIDGE_CODEX_BIN: '', PATH: `"${quotedDir}"` },
      exists: filesOnly([quotedExe]),
      platform: 'win32',
    }),
    quotedExe,
    'later empty MULTI_AGENT_BRIDGE_CODEX_BIN key overrides earlier lowercase key on win32',
  );

  // 3. MSIX / alternative %LOCALAPPDATA%\\OpenAI\\Codex\\bin\\codex.exe fallback when Programs\\ path is absent.
  const altLocalExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'codex.exe');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: localAppData },
      exists: filesOnly([altLocalExe]),
      platform: 'win32',
    }),
    altLocalExe,
  );

  // 4. %APPDATA%\\npm fallback resolves both direct codex.exe and vendored codex.cmd shim when APPDATA is set in env.
  const npmDir = path.win32.join(appData, 'npm');
  const npmDirectExe = path.win32.join(npmDir, 'codex.exe');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: '', AppData: appData },
      exists: filesOnly([npmDirectExe]),
      platform: 'win32',
    }),
    npmDirectExe,
  );

  const npmShimPath = path.win32.join(npmDir, 'codex.cmd');
  const npmVendored = path.win32.join(npmDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: '', APPDATA: appData },
      exists: filesOnly([npmShimPath, npmVendored]),
      read: () => npmShim('%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js'),
      realpath: p => p,
      arch: 'x64',
      platform: 'win32',
    }),
    npmVendored,
  );

  // 5. Last-key empty APPDATA, UNC/relative APPDATA, and non-win32 platforms never trigger %APPDATA%\\npm fallback.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: '', AppData: appData, APPDATA: '' },
      exists: filesOnly([npmDirectExe]),
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: '', APPDATA: '\\\\evil\\share' },
      exists: () => true,
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '', LOCALAPPDATA: localAppData, APPDATA: appData },
      exists: filesOnly([altLocalExe, npmDirectExe]),
      platform: 'darwin',
    }),
    null,
  );

  // 6. POSIX platform uses ':' delimiter and path.posix.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: '/usr/local/bin:/opt/codex/bin' },
      exists: filesOnly(['/opt/codex/bin/codex.exe']),
      platform: 'darwin',
    }),
    '/opt/codex/bin/codex.exe',
  );
});

test('R2-3: Windows %~dp0 and %dp0% shims without a redundant backslash resolve codex.js cleanly', () => {
  const dir = 'C:\\pnpm';
  const nested = path.win32.join(dir, 'node_modules', '@openai', 'codex');
  const vendoredX64 = path.win32.join(nested, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  const readNoSlash = text => file => {
    assert.equal(file, path.win32.join(dir, 'codex.cmd'));
    return text;
  };

  // 1. %~dp0node_modules\... (no backslash after %~dp0, matching cmd.exe's trailing backslash expansion)
  const noSlashPnpm = pnpmShim('%~dp0node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: dir },
      exists: filesOnly([path.win32.join(dir, 'codex.cmd'), vendoredX64]),
      read: readNoSlash(noSlashPnpm),
      realpath: p => p,
      arch: 'x64',
      platform: 'win32',
    }),
    vendoredX64,
  );

  // 2. Same shim when the PATH directory itself has a trailing backslash
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: `${dir}\\` },
      exists: filesOnly([path.win32.join(dir, 'codex.cmd'), vendoredX64]),
      read: readNoSlash(noSlashPnpm),
      realpath: p => p,
      arch: 'x64',
      platform: 'win32',
    }),
    vendoredX64,
  );

  // 3. %dp0%node_modules\... without backslash and forward-slash %~dp0node_modules/...
  for (const text of [
    npmShim('%dp0%node_modules\\@openai\\codex\\bin\\codex.js'),
    pnpmShim('%~dp0node_modules/@openai/codex/bin/codex.js'),
  ]) {
    assert.equal(
      resolveCodexExecutable({
        env: { PATH: dir },
        exists: filesOnly([path.win32.join(dir, 'codex.cmd'), vendoredX64]),
        read: readNoSlash(text),
        realpath: p => p,
        arch: 'x64',
        platform: 'win32',
      }),
      vendoredX64,
    );
  }

  // 4. Upward relative %~dp0..\global\5\... without redundant backslash, resolved through realpath junction
  const binDir = path.win32.join(dir, 'bin');
  const linked = path.win32.join(dir, 'global', '5', 'node_modules', '@openai', 'codex');
  const store = path.win32.join(dir, 'global', '5', '.pnpm', '@openai+codex@0.162.1', 'node_modules', '@openai');
  const junctionExe = path.win32.join(store, 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  const upwardNoSlash = pnpmShim('%~dp0..\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: binDir },
      exists: filesOnly([path.win32.join(binDir, 'codex.cmd'), junctionExe]),
      read: () => upwardNoSlash,
      realpath: file => (file === linked ? path.win32.join(store, 'codex') : file),
      arch: 'x64',
      platform: 'win32',
    }),
    junctionExe,
  );
});

test('R10 C4-P2-3: LAUNCHER rejects drive-relative and NUL-containing shim paths while accepting rooted drive paths', () => {
  const dir = 'C:\\shims';
  const relRoot = path.win32.resolve('C:custom', 'node_modules', '@openai', 'codex');
  const relExe = path.win32.join(relRoot, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  // Drive-relative "C:custom\...\codex.js" (missing slash after C:) must NOT be matched by LAUNCHER.
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: dir },
      exists: filesOnly([path.win32.join(dir, 'codex.cmd'), relExe]),
      read: () => pnpmShim('C:custom\\node_modules\\@openai\\codex\\bin\\codex.js'),
      realpath: p => p,
      arch: 'x64',
      platform: 'win32',
    }),
    null,
  );

  // Path containing a NUL byte must NOT be matched by LAUNCHER.
  const nulRoot = 'C:\\custom\0bad\\node_modules\\@openai\\codex';
  const nulExe = path.win32.join(nulRoot, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  assert.equal(
    resolveCodexExecutable({
      env: { PATH: dir },
      exists: filesOnly([path.win32.join(dir, 'codex.cmd'), nulExe]),
      read: () => pnpmShim('C:\\custom\0bad\\node_modules\\@openai\\codex\\bin\\codex.js'),
      realpath: p => p,
      arch: 'x64',
      platform: 'win32',
    }),
    null,
  );

  // Properly rooted drive paths (both backslash and forward slash) continue to resolve.
  const rootedPkg = path.win32.join('D:\\tools', 'node_modules', '@openai', 'codex');
  const rootedExe = path.win32.join(rootedPkg, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', X64[1], 'bin', 'codex.exe');
  for (const target of [
    'D:\\tools\\node_modules\\@openai\\codex\\bin\\codex.js',
    'D:/tools/node_modules/@openai/codex/bin/codex.js',
  ]) {
    assert.equal(
      resolveCodexExecutable({
        env: { PATH: dir },
        exists: filesOnly([path.win32.join(dir, 'codex.cmd'), rootedExe]),
        read: () => pnpmShim(target),
        realpath: p => p,
        arch: 'x64',
        platform: 'win32',
      }),
      rootedExe,
      target,
    );
  }
});
