import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ANTIGRAVITY_MAX_ARG_UNITS,
  ANTIGRAVITY_MAX_WIN32_CMDLINE_UNITS,
  estimateWin32CommandLineLength,
  resolveAntigravityExecutable,
  validateAntigravityMessageArgs,
} from '../lib/providers/antigravity/binary.mjs';

const filesOnly = known => candidate => known.includes(candidate);

test('Windows agentapi.bat shim parses quoted native .exe with spaces and Unicode', () => {
  const shim = 'C:\\Users\\Alice\\.gemini\\antigravity\\bin\\agentapi.bat';
  const exe = 'C:\\Users\\Иван Петров\\AppData\\Local\\Programs\\Antigravity IDE\\agy.exe';
  const content = `@echo off\r\nREM Antigravity shim\r\n:: comment\r\nsetlocal\r\n"${exe}" agentapi %*\r\nendlocal\r\n`;
  const resolved = resolveAntigravityExecutable({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: {},
    exists: filesOnly([shim, exe]),
    read: file => {
      assert.equal(file, shim);
      return content;
    },
  });
  assert.deepEqual(resolved, { command: exe, prefixArgs: ['agentapi'] });
});

test('Windows agentapi.bat shim resolves %~dp0 relative paths and distinguishes agy vs agentapi', () => {
  const shimDir = 'C:\\Users\\Alice\\.gemini\\antigravity\\bin';
  const shim = path.win32.join(shimDir, 'agentapi.bat');
  const agentapiExe = path.win32.resolve(shimDir, '..\\native\\agentapi.exe');
  const agyExe = path.win32.resolve(shimDir, 'agy.exe');

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      env: {},
      exists: filesOnly([shim, agentapiExe]),
      read: () => '@echo off\r\n"%~dp0\\..\\native\\agentapi.exe" %*\r\n',
    }),
    { command: agentapiExe, prefixArgs: [] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      env: {},
      exists: filesOnly([shim, agyExe]),
      read: () => '@"%~dp0agy.exe" %*\r\n',
    }),
    { command: agyExe, prefixArgs: ['agentapi'] },
  );
});

test('Windows agentapi.bat shim rejects shell metacharacters, multi-command, non-.exe, and unparseable content fail-closed', () => {
  const shim = 'C:\\tools\\agentapi.bat';
  const exe = 'C:\\tools\\agy.exe';
  const rejectedContents = [
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* & calc.exe\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* | more\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* > out.txt\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* < in.txt\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" ^agentapi %*\r\n',
    '@echo off\r\n"%TEMP%\\agy.exe" agentapi %*\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %*;echo hi\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* !VAR!\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %* `id`\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %*\0\r\n',
    '@echo off\r\n"C:\\tools\\agy.exe" agentapi %*\r\n"C:\\tools\\agy.exe" agentapi %*\r\n',
    '@echo off\r\n"C:\\tools\\other.cmd" agentapi %*\r\n',
    '@echo off\r\n"C:\\tools\\node.exe" "C:\\tools\\script.js" %*\r\n',
    '@echo off\r\nrelative\\agy.exe agentapi %*\r\n',
    '',
    '   \r\n',
    '@echo off\r\nREM only comments\r\n',
  ];

  for (const text of rejectedContents) {
    const viaOverride = resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, exe, 'C:\\tools\\other.cmd', 'C:\\tools\\node.exe']),
      read: () => text,
    });
    assert.equal(viaOverride, null, `expected null for shim: ${JSON.stringify(text)}`);
  }

  // Missing target exe also returns null and never returns .bat as command.
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim]),
      read: () => `@echo off\r\n"${exe}" agentapi %*\r\n`,
    }),
    null,
  );

  // Unreadable shim fails closed.
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, exe]),
      read: () => { throw new Error('EACCES'); },
    }),
    null,
  );
});

test('MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN override wins or returns null without falling back', () => {
  const overrideAgy = '/custom/bin/agy';
  const overrideAgentapi = '/custom/bin/agentapi';
  const fallback = '/Users/alice/.gemini/bin/agy';

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: overrideAgy, PATH: '/usr/local/bin' },
      exists: filesOnly([overrideAgy, fallback]),
    }),
    { command: overrideAgy, prefixArgs: ['agentapi'] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: overrideAgentapi, PATH: '/usr/local/bin' },
      exists: filesOnly([overrideAgentapi, fallback]),
    }),
    { command: overrideAgentapi, prefixArgs: [] },
  );

  // Non-existent override must return null without falling back to home or PATH.
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: '/does/not/exist/agy', PATH: '/usr/local/bin' },
      exists: filesOnly([fallback, '/usr/local/bin/agy']),
    }),
    null,
  );
});

test('Windows default home and PATH search order prefers agentapi.bat -> agy.exe -> PATH', () => {
  const homeDir = 'C:\\Users\\Alice';
  const defaultBat = path.win32.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi.bat');
  const batTarget = 'C:\\Program Files\\Antigravity\\agy.exe';
  const defaultAgy = path.win32.join(homeDir, '.gemini', 'bin', 'agy.exe');
  const pathDir1 = 'C:\\bin1';
  const pathDir2 = 'C:\\bin2';
  const pathAgy = path.win32.join(pathDir1, 'agy.exe');
  const pathAgentapi = path.win32.join(pathDir1, 'agentapi.exe');
  const pathBat = path.win32.join(pathDir2, 'agentapi.bat');
  const pathBatTarget = 'C:\\opt\\agentapi.exe';

  // 1. Default agentapi.bat wins when parseable.
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { Path: `${pathDir1};${pathDir2}` },
      exists: filesOnly([defaultBat, batTarget, defaultAgy, pathAgy]),
      read: () => `@echo off\r\n"${batTarget}" agentapi %*\r\n`,
    }),
    { command: batTarget, prefixArgs: ['agentapi'] },
  );

  // 2. Unparseable default agentapi.bat falls through to default agy.exe (never returning .bat).
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { Path: `${pathDir1};${pathDir2}` },
      exists: filesOnly([defaultBat, defaultAgy, pathAgy]),
      read: () => '@echo off\r\n"C:\\bad" & evil\r\n',
    }),
    { command: defaultAgy, prefixArgs: ['agentapi'] },
  );

  // 3. PATH search: agy.exe before agentapi.exe before agentapi.bat (and honors Path casing).
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { Path: `${pathDir1};${pathDir2}` },
      exists: filesOnly([pathAgy, pathAgentapi, pathBat, pathBatTarget]),
      read: () => `@echo off\r\n"${pathBatTarget}" %*\r\n`,
    }),
    { command: pathAgy, prefixArgs: ['agentapi'] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { Path: `${pathDir1};${pathDir2}` },
      exists: filesOnly([pathAgentapi, pathBat, pathBatTarget]),
      read: () => `@echo off\r\n"${pathBatTarget}" %*\r\n`,
    }),
    { command: pathAgentapi, prefixArgs: [] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { Path: `${pathDir1};${pathDir2}` },
      exists: filesOnly([pathBat, pathBatTarget]),
      read: () => `@echo off\r\n"${pathBatTarget}" %*\r\n`,
    }),
    { command: pathBatTarget, prefixArgs: [] },
  );

  assert.equal(
    resolveAntigravityExecutable({ platform: 'win32', homeDir, env: { PATH: '' }, exists: () => false }),
    null,
  );
});

test('macOS default home and PATH search order prefers ~/.gemini/bin/agy -> ~/.gemini/antigravity/bin/agentapi -> PATH', () => {
  const homeDir = '/Users/alice';
  const defaultAgy = '/Users/alice/.gemini/bin/agy';
  const defaultAgentapi = '/Users/alice/.gemini/antigravity/bin/agentapi';
  const pathAgy = '/opt/homebrew/bin/agy';
  const pathAgentapi = '/usr/local/bin/agentapi';

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin' },
      exists: filesOnly([defaultAgy, defaultAgentapi, pathAgy, pathAgentapi]),
    }),
    { command: defaultAgy, prefixArgs: ['agentapi'] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin' },
      exists: filesOnly([defaultAgentapi, pathAgy, pathAgentapi]),
    }),
    { command: defaultAgentapi, prefixArgs: [] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin' },
      exists: filesOnly([pathAgy, pathAgentapi]),
    }),
    { command: pathAgy, prefixArgs: ['agentapi'] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin' },
      exists: filesOnly([pathAgentapi]),
    }),
    { command: pathAgentapi, prefixArgs: [] },
  );

  assert.equal(
    resolveAntigravityExecutable({ platform: 'darwin', homeDir, env: { PATH: '' }, exists: () => false }),
    null,
  );
});

test('real on-disk Windows .bat shim resolves via default fs reader', {
  skip: process.platform !== 'win32' && 'Real Windows drive-letter shim path check.',
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeExe = path.join(dir, 'agy.exe');
  const shim = path.join(dir, 'agentapi.bat');
  fs.writeFileSync(fakeExe, '');
  fs.writeFileSync(shim, `@echo off\r\n"${fakeExe}" agentapi %*\r\n`);
  const resolved = resolveAntigravityExecutable({
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
  });
  assert.deepEqual(resolved, { command: path.win32.normalize(fakeExe), prefixArgs: ['agentapi'] });
});

test('validateAntigravityMessageArgs rejects empty, NUL, lone surrogates, and Windows > max units', () => {
  assert.throws(() => validateAntigravityMessageArgs('', { platform: 'win32' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs('   \n\t  ', { platform: 'darwin' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs(null, { platform: 'win32' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs('hello\0world', { platform: 'win32' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs('hello\0world', { platform: 'darwin' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs('bad\uD800surrogate', { platform: 'win32' }), err => err.reason === 'invalid_argument');
  assert.throws(() => validateAntigravityMessageArgs('bad\uDC00surrogate', { platform: 'darwin' }), err => err.reason === 'invalid_argument');

  const overLimit = 'a'.repeat(ANTIGRAVITY_MAX_ARG_UNITS + 1);
  assert.throws(() => validateAntigravityMessageArgs(overLimit, { platform: 'win32' }), err => err.reason === 'queued_message_too_long');

  // Exact boundary on win32 and over-limit on darwin are accepted.
  assert.doesNotThrow(() => validateAntigravityMessageArgs('a'.repeat(ANTIGRAVITY_MAX_ARG_UNITS), { platform: 'win32' }));
  assert.doesNotThrow(() => validateAntigravityMessageArgs(overLimit, { platform: 'darwin' }));
  assert.doesNotThrow(() => validateAntigravityMessageArgs('Valid body 🦊 & | %PATH% "quotes"\nПривет 世界', { platform: 'win32' }));
});

test('M4: parseBatShim rejects UNC and drive-relative paths; resolveAntigravityExecutable searches all 3 surfaces', () => {
  const shim = 'C:\\tools\\agentapi.bat';
  const uncTarget = '\\\\server\\share\\agy.exe';
  const driveRelativeTarget = '\\agy.exe';
  const driveRelativeSubdir = '\\tools\\agy.exe';
  const extendedUnc = '\\\\?\\C:\\tools\\agy.exe';

  for (const content of [
    `@echo off\r\n"${uncTarget}" agentapi %*\r\n`,
    `@echo off\r\n${uncTarget} agentapi %*\r\n`,
    `@echo off\r\n"${driveRelativeTarget}" agentapi %*\r\n`,
    `@echo off\r\n"${driveRelativeSubdir}" agentapi %*\r\n`,
    `@echo off\r\n"${extendedUnc}" agentapi %*\r\n`,
  ]) {
    const resolved = resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, uncTarget, driveRelativeTarget, driveRelativeSubdir, extendedUnc]),
      read: () => content,
    });
    assert.equal(resolved, null, `expected null for unsafe shim target: ${JSON.stringify(content)}`);
  }

  // Windows searches ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/bin/agentapi.bat in order.
  const winHome = 'C:\\Users\\Alice';
  const ideBat = path.win32.join(winHome, '.gemini', 'antigravity-ide', 'bin', 'agentapi.bat');
  const ideExe = 'C:\\Program Files\\Antigravity IDE\\agy.exe';
  const cliBat = path.win32.join(winHome, '.gemini', 'antigravity-cli', 'bin', 'agentapi.bat');
  const cliExe = 'C:\\Program Files\\Antigravity CLI\\agentapi.exe';

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: {},
      exists: filesOnly([ideBat, ideExe, cliBat, cliExe]),
      read: file => (file === ideBat ? `@echo off\r\n"${ideExe}" agentapi %*\r\n` : `@echo off\r\n"${cliExe}" %*\r\n`),
    }),
    { command: ideExe, prefixArgs: ['agentapi'] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: {},
      exists: filesOnly([cliBat, cliExe]),
      read: () => `@echo off\r\n"${cliExe}" %*\r\n`,
    }),
    { command: cliExe, prefixArgs: [] },
  );

  // macOS/POSIX searches ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/bin/agentapi in order.
  const macHome = '/Users/alice';
  const macIde = '/Users/alice/.gemini/antigravity-ide/bin/agentapi';
  const macCli = '/Users/alice/.gemini/antigravity-cli/bin/agentapi';

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: macHome,
      env: {},
      exists: filesOnly([macIde, macCli]),
    }),
    { command: macIde, prefixArgs: [] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: macHome,
      env: {},
      exists: filesOnly([macCli]),
    }),
    { command: macCli, prefixArgs: [] },
  );
});

test('H6: Windows CreateProcess quoted command-line length check rejects quote-heavy payloads that would exceed 32,767', () => {
  const allQuotes = '"'.repeat(ANTIGRAVITY_MAX_ARG_UNITS);
  const cmd = 'C:\\Program Files\\Antigravity\\agy.exe';
  const argv = ['agentapi', 'send-message', '--title=Bridge message', 'conv-1', allQuotes];

  // Quoting doubles every `"` -> well past Win32's 32,000 safety cap (and 32,767 hard limit).
  assert.ok(estimateWin32CommandLineLength(cmd, argv) > ANTIGRAVITY_MAX_WIN32_CMDLINE_UNITS);
  assert.throws(
    () => validateAntigravityMessageArgs(allQuotes, { platform: 'win32' }),
    err => err.reason === 'queued_message_too_long',
  );
  assert.throws(
    () => validateAntigravityMessageArgs(allQuotes, { platform: 'win32', command: cmd, args: argv }),
    err => err.reason === 'queued_message_too_long',
  );

  // A quote-heavy payload that stays inside the safety cap passes and stays strictly under 32,767.
  const safeQuotes = '"'.repeat(15_000);
  const safeArgv = ['agentapi', 'send-message', '--title=Bridge message', 'conv-1', safeQuotes];
  const estimated = estimateWin32CommandLineLength(cmd, safeArgv);
  assert.ok(estimated <= ANTIGRAVITY_MAX_WIN32_CMDLINE_UNITS);
  assert.ok(estimated < 32_767);
  assert.doesNotThrow(() => validateAntigravityMessageArgs(safeQuotes, { platform: 'win32', command: cmd, args: safeArgv }));
});

test('Wave 1B: ANTIGRAVITY_AGENTAPI_EXE resolves with full guards and falls through when stale or invalid', () => {
  const homeDir = 'C:\\Users\\Alice';
  const defaultAgy = path.win32.join(homeDir, '.gemini', 'bin', 'agy.exe');
  const ambientAgy = 'C:\\Program Files\\Antigravity\\agy.exe';
  const ambientAgentapi = 'C:\\Program Files\\Antigravity\\agentapi.exe';
  const ambientShim = 'C:\\Users\\Alice\\.gemini\\antigravity\\bin\\custom-agentapi.bat';
  const overrideExe = 'C:\\Custom\\agy.exe';

  // 1. MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN still wins over ANTIGRAVITY_AGENTAPI_EXE and fails closed when invalid.
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: overrideExe, ANTIGRAVITY_AGENTAPI_EXE: ambientAgy },
      exists: filesOnly([overrideExe, ambientAgy, defaultAgy]),
    }),
    { command: overrideExe, prefixArgs: ['agentapi'] },
  );
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: 'C:\\missing\\agy.exe', ANTIGRAVITY_AGENTAPI_EXE: ambientAgy },
      exists: filesOnly([ambientAgy, defaultAgy]),
    }),
    null,
    'explicit MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN must fail closed without falling back to ANTIGRAVITY_AGENTAPI_EXE',
  );

  // 2. Valid ANTIGRAVITY_AGENTAPI_EXE resolves before default home/PATH search (.exe and safe .bat shim).
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { ANTIGRAVITY_AGENTAPI_EXE: ambientAgentapi },
      exists: filesOnly([ambientAgentapi, defaultAgy]),
    }),
    { command: ambientAgentapi, prefixArgs: [] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { ANTIGRAVITY_AGENTAPI_EXE: ambientAgy },
      exists: filesOnly([ambientAgy, defaultAgy]),
    }),
    { command: ambientAgy, prefixArgs: ['agentapi'] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir,
      env: { ANTIGRAVITY_AGENTAPI_EXE: ambientShim },
      exists: filesOnly([ambientShim, ambientAgy, defaultAgy]),
      read: () => `@echo off\r\n"${ambientAgy}" agentapi %*\r\n`,
    }),
    { command: ambientAgy, prefixArgs: ['agentapi'] },
  );

  // 3. Stale/missing, UNC, relative, non-.exe, or unsafe .bat ANTIGRAVITY_AGENTAPI_EXE falls through cleanly to default agy.exe!
  for (const badAmbient of [
    'C:\\stale\\deleted\\agentapi.exe',
    '\\\\evil\\share\\agentapi.exe',
    '.\\relative\\agentapi.exe',
    'C:\\tools\\agentapi.ps1',
    ambientShim,
  ]) {
    assert.deepEqual(
      resolveAntigravityExecutable({
        platform: 'win32',
        homeDir,
        env: { ANTIGRAVITY_AGENTAPI_EXE: badAmbient },
        exists: filesOnly([defaultAgy, 'C:\\tools\\agentapi.ps1', ambientShim, '\\\\evil\\share\\agentapi.exe']),
        read: () => '@echo off\r\n"C:\\bad.exe" & calc.exe\r\n',
      }),
      { command: defaultAgy, prefixArgs: ['agentapi'] },
      `invalid ambient ANTIGRAVITY_AGENTAPI_EXE (${badAmbient}) must fall through to default agy.exe`,
    );
  }

  // 4. POSIX ANTIGRAVITY_AGENTAPI_EXE resolves valid local absolute binary and falls through when missing/relative.
  const posixHome = '/Users/alice';
  const posixDefault = '/Users/alice/.gemini/bin/agy';
  const posixAmbient = '/opt/antigravity/bin/agentapi';
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: posixHome,
      env: { ANTIGRAVITY_AGENTAPI_EXE: posixAmbient },
      exists: filesOnly([posixAmbient, posixDefault]),
    }),
    { command: posixAmbient, prefixArgs: [] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'darwin',
      homeDir: posixHome,
      env: { ANTIGRAVITY_AGENTAPI_EXE: 'relative/agentapi' },
      exists: filesOnly([posixDefault]),
    }),
    { command: posixDefault, prefixArgs: ['agentapi'] },
  );
});

test('R1-11: Windows last-key case-insensitive env, isolated homeDir (no os.homedir leak), quoted PATH segments, and LOCALAPPDATA\\agy\\bin\\agy.exe order', () => {
  const winHome = 'C:\\Users\\Alice';
  const localAppData = 'C:\\Users\\Alice\\AppData\\Local';
  const defaultBat = path.win32.join(winHome, '.gemini', 'antigravity', 'bin', 'agentapi.bat');
  const defaultAgy = path.win32.join(winHome, '.gemini', 'bin', 'agy.exe');
  const localAgy = path.win32.join(localAppData, 'agy', 'bin', 'agy.exe');
  const pathDir = 'C:\\Program Files\\Antigravity\\bin';
  const pathAgy = path.win32.join(pathDir, 'agy.exe');

  // 1. Last-key case-insensitive Windows lookup honors overrides (including empty override!).
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: {
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: 'C:\\old\\agy.exe',
        multi_agent_bridge_antigravity_bin: 'C:\\new\\agy.exe',
      },
      exists: filesOnly(['C:\\old\\agy.exe', 'C:\\new\\agy.exe']),
    }),
    { command: 'C:\\new\\agy.exe', prefixArgs: ['agentapi'] },
  );
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: {
        PATH: pathDir,
        Path: '',
      },
      exists: filesOnly([pathAgy]),
    }),
    null,
    'last-key empty Path must override earlier PATH on win32',
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: {
        ANTIGRAVITY_AGENTAPI_EXE: 'C:\\old\\agentapi.exe',
        antigravity_agentapi_exe: 'C:\\new\\agentapi.exe',
      },
      exists: filesOnly(['C:\\old\\agentapi.exe', 'C:\\new\\agentapi.exe']),
    }),
    { command: 'C:\\new\\agentapi.exe', prefixArgs: [] },
  );

  // 2. Default homeDir is derived from env (USERPROFILE/HOME) and NEVER leaks host os.homedir() for isolated env!
  const hostHomeAgy = path.win32.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
  const probedWhenIsolated = [];
  assert.equal(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: '' },
      exists: candidate => {
        probedWhenIsolated.push(candidate);
        return candidate === hostHomeAgy;
      },
    }),
    null,
    'isolated env without USERPROFILE/HOME must NOT fall back to host os.homedir()',
  );
  assert.equal(probedWhenIsolated.includes(hostHomeAgy), false);

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\Old', userprofile: winHome },
      exists: filesOnly([defaultAgy]),
    }),
    { command: defaultAgy, prefixArgs: ['agentapi'] },
  );

  // 3. Trimmed & surrounding-quoted Windows PATH segments resolve cleanly (UNC/relative still rejected).
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: { Path: ` "relative\\dir" ; "\\\\evil\\share\\bin" ;  "${pathDir}"  ` },
      exists: filesOnly([pathAgy, '\\\\evil\\share\\bin\\agy.exe']),
    }),
    { command: pathAgy, prefixArgs: ['agentapi'] },
  );

  // 4. %LOCALAPPDATA%\agy\bin\agy.exe is probed AFTER .gemini\bin\agy.exe / agentapi.bat and BEFORE PATH.
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: { localappdata: localAppData, Path: pathDir },
      exists: filesOnly([defaultBat, 'C:\\bat\\agy.exe', defaultAgy, localAgy, pathAgy]),
      read: () => '@echo off\r\n"C:\\bat\\agy.exe" agentapi %*\r\n',
    }),
    { command: 'C:\\bat\\agy.exe', prefixArgs: ['agentapi'] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: { localappdata: localAppData, Path: pathDir },
      exists: filesOnly([defaultAgy, localAgy, pathAgy]),
    }),
    { command: defaultAgy, prefixArgs: ['agentapi'] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: { localappdata: localAppData, Path: pathDir },
      exists: filesOnly([localAgy, pathAgy]),
    }),
    { command: localAgy, prefixArgs: ['agentapi'] },
  );
  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      homeDir: winHome,
      env: { LOCALAPPDATA: localAppData, localappdata: '', Path: pathDir },
      exists: filesOnly([localAgy, pathAgy]),
    }),
    { command: pathAgy, prefixArgs: ['agentapi'] },
    'empty last-key localappdata must skip LOCALAPPDATA probe and fall through to PATH',
  );
});

test('R10 C2 P2-5: parseBatShim allows safe quoted %~dp0 metachar subdir paths while still rejecting unquoted and QUOTED_TARGET_FORBIDDEN chars', () => {
  const shimDir = 'C:\\Users\\Alice\\.gemini\\antigravity\\bin';
  const shim = path.win32.join(shimDir, 'agentapi.bat');
  const rdExe = path.win32.join(shimDir, 'R&D', 'agentapi.exe');
  const bangExe = path.win32.join(shimDir, 'A;B!^C', 'agy.exe');

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, rdExe]),
      read: () => '@echo off\r\n"%~dp0R&D\\agentapi.exe" %*\r\n',
    }),
    { command: rdExe, prefixArgs: [] },
  );

  assert.deepEqual(
    resolveAntigravityExecutable({
      platform: 'win32',
      env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
      exists: filesOnly([shim, bangExe]),
      read: () => '@echo off\r\n"%~dp0\\A;B!^C\\agy.exe" agentapi %*\r\n',
    }),
    { command: bangExe, prefixArgs: ['agentapi'] },
  );

  for (const badContent of [
    '@echo off\r\n%~dp0R&D\\agentapi.exe %*\r\n',
    '@echo off\r\n"%~dp0bad|pipe\\agentapi.exe" %*\r\n',
    '@echo off\r\n"%~dp0bad<lt\\agentapi.exe" %*\r\n',
    '@echo off\r\n"%~dp0%EVIL%\\agentapi.exe" %*\r\n',
    '@echo off\r\n"%~dp0bad`tick\\agentapi.exe" %*\r\n',
    '@echo off\r\n"%~dp0bad*glob\\agentapi.exe" %*\r\n',
  ]) {
    assert.equal(
      resolveAntigravityExecutable({
        platform: 'win32',
        env: { MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: shim },
        exists: () => true,
        read: () => badContent,
      }),
      null,
      `expected unsafe shim to be rejected: ${JSON.stringify(badContent)}`,
    );
  }
});
