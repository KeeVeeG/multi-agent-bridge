import { legacyStage } from './fixtures/legacy-stage.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { main, prepareInstallation, installApplications, opencodeStageKind, PLUGIN_NAME, RUNTIME_FILES, writeJsonAtomic } from '../scripts/install.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const legacy = 'codex-claude-desktop-bridge';
const json = (name, value) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, JSON.stringify(value)); };
const read = name => fs.readFileSync(name, 'utf8');
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-install-case-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const calls = [], logs = [], stage = path.join(homeDir, 'plugins', PLUGIN_NAME), catalog = path.join(homeDir, '.agents/plugins/marketplace.json');
  return { homeDir, stage, catalog, calls, logs, options: { homeDir, env: {}, log: text => logs.push(text), execute(app, args) { calls.push([app, ...args]); return '[]'; } } };
}
const mutations = calls => calls.filter(([, command, action, verb]) => command === 'plugin' && (action === 'marketplace' ? verb !== 'list' : action !== 'list'));

test('Installer privacy keeps unknown arguments out of CLI stderr and main errors', async t => {
  const f = fixture(t), option = '--unknown=PRIVATE\nextra line';
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/install.mjs'), option], {
    cwd: f.homeDir, env: { HOME: f.homeDir, USERPROFILE: f.homeDir }, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Installation failed: Unknown option\..*--help[^\r\n]*\r?\n$/);
  assert.doesNotMatch(result.stderr, /PRIVATE/);
  await assert.rejects(main([option], f.options), error => /Unknown option/.test(error.message) && !error.message.includes('PRIVATE'));
  assert.deepEqual(f.calls, []);
});

test('Installer privacy reports file errors without native exception text or profile paths', async t => {
  const f = fixture(t), target = path.join(f.homeDir, 'PRIVATE', 'opencode.json');
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === target) throw Object.assign(new Error(`access denied: ${file}`), { code: 'EACCES', path: file });
    return readFile(file, ...args);
  });
  await assert.rejects(main(['--opencode'], { ...f.options, env: { OPENCODE_CONFIG_DIR: path.dirname(target) } }),
    error => /EACCES.*permissions/.test(error.message) && !error.message.includes('PRIVATE') && !error.path);
  assert.deepEqual(f.logs, []);
});

test('Installer privacy keeps client errors private during installation and rollback', async t => {
  const f = fixture(t);
  await assert.rejects(main(['--claude'], { ...f.options, execute(app, args) {
    if (args[1] === 'install' || args[2] === 'remove') throw new Error(`PRIVATE ${f.homeDir}\nclient stderr`);
    return '[]';
  } }), error => /claude plugin install failed.*Rollback could not finish.*claude plugin marketplace remove failed/.test(error.message)
      && !/PRIVATE|client stderr/.test(error.message) && !error.message.includes(f.homeDir));
  assert.ok(f.logs.some(line => line.includes('Prepared')));
  assert.ok(f.logs.every(line => !line.includes(f.homeDir) && !line.includes('PRIVATE')));
  assert.equal(fs.existsSync(f.stage), false);
});

test('Installer privacy keeps failed legacy cleanup separate from successful installation', async t => {
  const f = fixture(t);
  let versionChecks = 0;
  const result = await main(['--claude'], { ...f.options, execute(app, args) {
    if (args[0] === '--version' && ++versionChecks === 2) throw new Error(`PRIVATE ${f.homeDir}\nclient stderr`);
    return '[]';
  } });
  assert.equal(result.cleanupPending, true);
  assert.ok(f.logs.some(line => /legacy cleanup is incomplete.*claude --version failed/.test(line)));
  assert.ok(f.logs.every(line => !line.includes(f.homeDir) && !/PRIVATE|client stderr/.test(line)));
  assert.equal(result.destination, f.stage);
});

test('OpenCode rejects a junction above the parent of an explicit external configuration directory', async t => {
  const f = fixture(t), junction = path.join(path.parse(f.homeDir).root, `bridge-junction-${randomUUID()}`);
  const config = path.join(junction, 'PRIVATE', 'opencode'), stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === junction) return { isSymbolicLink: () => true };
    // Keep even the regression case read-only. A missed junction reaches the directory check.
    if (file === config || file === path.dirname(config)) return { isSymbolicLink: () => false, isDirectory: () => false };
    return stat(file, ...args);
  });
  await assert.rejects(main(['--opencode'], { ...f.options, env: { OPENCODE_CONFIG_DIR: config } }),
    error => /symbolic link/.test(error.message) && !error.message.includes(junction));
  assert.deepEqual(f.calls, []);
});

test('Installer privacy protects malformed configuration and CLI output from JSON error excerpts', async t => {
  const f = fixture(t), sample = 'PRIVATE';
  const rejected = async (args, options) => {
    let message;
    try { await main(args, options); } catch (error) { message = error.message; }
    assert.ok(message && !message.includes(sample) && !f.logs.join('').includes(sample));
  };
  for (const [file, flag] of [[path.join(f.homeDir, '.config/opencode/opencode.json'), '--opencode'], [f.catalog, '--codex']]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, sample);
    await rejected([flag], f.options);
    assert.equal(read(file), sample);
  }
  await rejected(['--claude'], { ...f.options, execute: () => sample });
  assert.equal(fs.existsSync(f.stage), false);
});

test('Installer privacy blocks child environment tracing before staging or invoking a client', async t => {
  const f = fixture(t);
  await assert.rejects(main(['--claude'], { ...f.options, env: { NODE_DEBUG: 'child_process' } }), /NODE_DEBUG/);
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.stage), false);
});

test('OpenCode ownership excludes a marked Antigravity runtime even with a shared configuration root', t => {
  const f = fixture(t);
  const { antigravityDestination } = prepareInstallation({ ...f.options, antigravity: true, claude: false, codex: false });
  assert.equal(opencodeStageKind(antigravityDestination), null);
});

test('OpenCode keeps a disabled bridge from opencode.json when opencode.jsonc only configures other settings', t => {
  const f = fixture(t), config = path.join(f.homeDir, '.config/opencode');
  json(path.join(config, 'opencode.json'), { mcp: { servers: { [PLUGIN_NAME]: { disabled: true } } } });
  const higher = path.join(config, 'opencode.jsonc');
  json(higher, { model: 'preserve' });
  const prepared = prepareInstallation({ ...f.options, opencode: true, claude: false, codex: false });
  assert.equal(JSON.parse(read(higher)).mcp.servers[PLUGIN_NAME].disabled, true);
  const refs = [...read(prepared.opencodeSkillPath).matchAll(/\]\((\.\.\/\.\.\/[^)#]+)/g)];
  assert.ok(refs.length > 0);
  for (const [, ref] of refs) {
    const file = path.resolve(path.dirname(prepared.opencodeSkillPath), ref);
    assert.ok(file.startsWith(prepared.opencodeDestination + path.sep) && fs.existsSync(file));
  }
  prepared.undo();
  fs.writeFileSync(higher, '// preserve\n{}');
  const manual = prepareInstallation({ ...f.options, opencode: true, claude: false, codex: false });
  assert.equal(JSON.parse(manual.opencodeManualConfigSnippet).mcp.servers[PLUGIN_NAME].disabled, true);
});

for (const provider of ['antigravity', 'opencode']) {
  test(`In-place ${provider} upgrade restores the predecessor if temporary stage cleanup stays locked`, t => {
    const f = fixture(t);
    const options = { ...f.options, [provider]: true, codex: false, claude: false, liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 } };
    const destination = prepareInstallation(options)[`${provider}Destination`];
    const runtime = path.join(destination, 'lib/entry-point.mjs');
    fs.writeFileSync(runtime, 'prior build');
    const { renameSync, rmSync } = fs;
    const locked = () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); };
    t.mock.method(fs, 'renameSync', (from, to) => from === destination ? locked() : renameSync(from, to));
    t.mock.method(fs, 'rmSync', (file, opts) => path.basename(file).startsWith(`.${PLUGIN_NAME}.stage-`) ? locked() : rmSync(file, opts));
    assert.throws(() => prepareInstallation(options), /held|EBUSY/);
    assert.ok(read(runtime) === 'prior build');
    t.mock.restoreAll();
    assert.doesNotThrow(() => prepareInstallation(options));
  });
}

for (const provider of ['antigravity', 'opencode']) {
  test(`Late ${provider} destination parent redirection blocks sidecar and skill publication`, t => {
    const f = fixture(t);
    const ag = provider === 'antigravity';
    const config = path.join(f.homeDir, ag ? '.gemini/config' : '.config/opencode');
    const destination = path.join(config, ag ? 'plugins' : '', PLUGIN_NAME);
    const parent = path.join(config, ag ? 'sidecars' : 'skills');
    const unrelated = path.join(f.homeDir, 'unrelated');
    fs.mkdirSync(unrelated);
    const { renameSync } = fs;
    t.mock.method(fs, 'renameSync', (from, to) => {
      renameSync(from, to);
      if (to === destination && path.basename(from).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        fs.symlinkSync(unrelated, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
    });
    assert.throws(() => prepareInstallation({ ...f.options, [provider]: true, codex: false, claude: false }), /symbolic link/);
    assert.deepEqual(fs.readdirSync(unrelated), []);
    assert.equal(fs.existsSync(destination), false);
  });
}

test('I01: a source copy under the current plugin name is not a stage, even with matching native manifests', async t => {
  const f = fixture(t); json(path.join(f.stage, '.codex-plugin/plugin.json'), { name: PLUGIN_NAME });
  json(path.join(f.stage, '.claude-plugin/plugin.json'), { name: PLUGIN_NAME }); json(path.join(f.stage, '.git/fixture'), { keep: true });
  fs.writeFileSync(path.join(f.stage, 'notes.txt'), 'local work');
  await assert.rejects(main(['--codex'], f.options), /not a verified installer stage/);
  assert.equal(read(path.join(f.stage, 'notes.txt')), 'local work'); assert.equal(fs.existsSync(f.catalog), false);
  assert.deepEqual(mutations(f.calls), []);
});

test('A01/A02: malformed catalog and preparation-only cannot unregister or displace a legacy checkout', async t => {
  const f = fixture(t); const old = path.join(f.homeDir, 'plugins', legacy); json(path.join(old, 'work.json'), { keep: true });
  const oldRow = { name: legacy, source: { source: 'local', path: `./plugins/${legacy}` } };
  json(f.catalog, {}); await assert.rejects(main([], f.options), /marketplace/);
  assert.deepEqual(mutations(f.calls), []); assert.equal(read(path.join(old, 'work.json')), '{"keep":true}');
  json(f.catalog, { name: 'personal', plugins: [oldRow] });
  await main(['--prepare-only'], f.options); assert.deepEqual(JSON.parse(read(f.catalog)).plugins[0], oldRow);
  assert.deepEqual(mutations(f.calls), []); assert.equal(read(path.join(old, 'work.json')), '{"keep":true}');
});

test('A02: a second app refusal restores previous stage, catalog and new registrations and never unregisters the fallback', async t => {
  const f = fixture(t); prepareInstallation({ homeDir: f.homeDir, sourceRoot: root, codex: false, env: {} });
  const original = read(path.join(f.stage, 'package.json')); const catalog = JSON.stringify({ name: 'personal', plugins: [{ name: legacy, source: { source: 'local', path: `./plugins/${legacy}` } }] });
  fs.mkdirSync(path.dirname(f.catalog), { recursive: true }); fs.writeFileSync(f.catalog, catalog);
  const registered = new Set(), calls = [], config = path.join(f.homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  await assert.rejects(main([], { ...f.options, execute(app, args) {
    calls.push([app, ...args]); const [, action, id] = args;
    if (app === 'codex' && action === 'add') { registered.add(id); fs.writeFileSync(config, `[plugins."${id}"]\nenabled = true\n`); }
    if (app === 'codex' && action === 'remove') { registered.delete(id); fs.writeFileSync(config, ''); }
    if (app === 'claude' && action === 'marketplace') { if (id === 'add') registered.add('local-market'); if (id === 'remove') registered.delete('local-market'); }
    if (app === 'claude' && action === 'install') throw new Error('App refused fixture');
    return '[]';
  } }), /claude plugin install failed/);
  assert.equal(registered.size, 0); assert.equal(read(path.join(f.stage, 'package.json')), original); assert.equal(read(f.catalog), catalog);
  assert.equal(mutations(calls).some(call => call.some(arg => String(arg).includes(legacy))), false);
});

test('I03: installer follows the npm Codex shim to its native executable without a shell', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t); const bin = path.join(f.homeDir, 'bin');
  const exe = path.join(bin, 'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  // Do not hard-link the running test engine: Windows can deny unlink of even its other name.
  fs.copyFileSync(process.execPath, exe);
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 89');
  // A disposable Node binary stands in for the native CLI. Only the add event is counted.
  const preload = path.join(bin, 'fixture.cjs'), mark = path.join(bin, 'add-count');
  fs.writeFileSync(preload, `if (process.argv.includes('add')) require('node:fs').appendFileSync(${JSON.stringify(mark)}, '1'); process.exit(0);`);
  const env = { SystemRoot: process.env.SystemRoot, PATH: bin, HOME: f.homeDir, USERPROFILE: f.homeDir, TEMP: f.homeDir, TMP: f.homeDir,
    CODEX_HOME: path.join(f.homeDir, 'codex'), CLAUDE_CONFIG_DIR: path.join(f.homeDir, 'claude'), NODE_OPTIONS: `--require="${preload.split(path.sep).join('/')}"` };
  await main(['--codex'], { homeDir: f.homeDir, env, log() {} }); assert.equal(read(mark), '1');
});

test('W09: compare the registered filesystem object, not case-folded marketplace path strings', t => {
  const f = fixture(t), alias = path.join(f.homeDir, 'alternate-spelling');
  const prepared = prepareInstallation({ homeDir: f.homeDir, sourceRoot: root, codex: false, env: {} });
  fs.symlinkSync(prepared.destination, alias, process.platform === 'win32' ? 'junction' : 'dir');
  let location = alias, installed = 0;
  const options = { ...f.options, execute(app, args) {
    if (args[1] === 'marketplace') return JSON.stringify([{ name: 'multi-agent-local', source: { source: 'directory', path: location } }]);
    if (args[1] === 'install') installed++;
    return '[]';
  }, grantPermission() { return { added: false, rule: 'fixture' }; } };
  // Some filesystems retain different canonical spellings for two lookups of the very same object.
  const original = fs.realpathSync; fs.realpathSync = Object.assign(file => [alias, prepared.destination].includes(file) ? file : original(file), { native: original.native });
  try {
    installApplications(prepared, options); assert.equal(installed, 1);
    location = path.join(f.homeDir, 'distinct'); fs.mkdirSync(location);
    assert.throws(() => installApplications(prepared, options), /different or unverifiable source/); assert.equal(installed, 1);
  } finally { fs.realpathSync = original; }
});

test('I04: a held, verified old stage backup defers cleanup after successful registration', async t => {
  const f = fixture(t); const prep = () => prepareInstallation({ homeDir: f.homeDir, sourceRoot: root, env: {} });
  prep(); const held = prep().backupDirectory; const remove = fs.rmSync;
  fs.rmSync = (name, ...args) => { if (name === held) throw Object.assign(new Error('held fixture'), { code: 'EBUSY' }); return remove(name, ...args); };
  let result; try { result = await main(['--codex'], f.options); } finally { fs.rmSync = remove; }
  assert.equal(result.cleanupPending, true); assert.ok(fs.existsSync(held)); assert.ok(fs.existsSync(result.destination));
  assert.equal(f.calls.filter(call => call[0] === 'codex' && call[2] === 'add').length, 1); assert.match(f.logs.join(' '), /installed; an older installer backup/);
});

function copyOwnedStage(source, target) {
  for (const relative of [...RUNTIME_FILES, '.bridge-installed', '.claude-plugin/marketplace.json']) {
    const dest = path.join(target, relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(source, relative), dest);
  }
}

test('I04b: pruneInstallationBackups continues pruning other owned backups past a persistently locked backup', async t => {
  const f = fixture(t);
  const first = prepareInstallation({ homeDir: f.homeDir, sourceRoot: root, env: {} });
  const pluginsDir = path.dirname(first.destination);
  const oldBackup1 = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-20250101000000001-${randomUUID()}`);
  const oldBackup2 = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-20250101000000002-${randomUUID()}`);
  const oldBackup3 = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-20250101000000003-${randomUUID()}`);
  for (const dir of [oldBackup1, oldBackup2, oldBackup3]) copyOwnedStage(first.destination, dir);
  const remove = fs.rmSync;
  let lockedAttempts = 0;
  fs.rmSync = (name, opts) => {
    if (path.resolve(String(name)) === path.resolve(oldBackup2)) {
      lockedAttempts++;
      assert.equal(opts?.recursive, true);
      assert.equal(opts?.force, true);
      throw Object.assign(new Error('persistently locked backup fixture'), { code: 'EACCES' });
    }
    return remove(name, opts);
  };
  let result;
  try {
    result = await main(['--codex'], f.options);
  } finally {
    fs.rmSync = remove;
  }
  assert.equal(result.cleanupPending, true);
  assert.equal(fs.existsSync(oldBackup3), false, 'prunable backup before the locked one must be removed');
  assert.equal(fs.existsSync(oldBackup1), false, 'prunable backup after the locked one must still be removed');
  assert.equal(fs.existsSync(oldBackup2), true, 'persistently locked backup remains until unlocked');
  assert.equal(fs.existsSync(result.backupDirectory), true);
  assert.equal(fs.existsSync(result.destination), true);
  assert.match(f.logs.join(' '), /installed; an older installer backup/);
  if (process.platform === 'win32') {
    assert.ok(lockedAttempts > 1, 'Windows backup pruning must retry sharing errors before deferring');
  } else {
    assert.equal(lockedAttempts, 1);
  }
});

test('I04c: pruneInstallationBackups retries transient Windows sharing errors before deferring cleanup', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  const first = prepareInstallation({ homeDir: f.homeDir, sourceRoot: root, env: {} });
  const pluginsDir = path.dirname(first.destination);
  const transientBackup = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-20250101000000001-${randomUUID()}`);
  copyOwnedStage(first.destination, transientBackup);
  const remove = fs.rmSync;
  let transientFailures = 0;
  const seenOpts = [];
  fs.rmSync = (name, opts) => {
    if (path.resolve(String(name)) === path.resolve(transientBackup)) {
      seenOpts.push(opts);
      if (transientFailures < 2) {
        transientFailures++;
        throw Object.assign(new Error('transient backup lock'), { code: transientFailures === 1 ? 'EBUSY' : 'EPERM' });
      }
    }
    return remove(name, opts);
  };
  let result;
  try {
    result = await main(['--codex'], f.options);
  } finally {
    fs.rmSync = remove;
  }
  assert.equal(transientFailures, 2);
  assert.equal(seenOpts.length, 3);
  assert.ok(seenOpts.every(opts => opts?.recursive === true && opts?.force === true));
  assert.equal(result.cleanupPending, undefined);
  assert.equal(fs.existsSync(transientBackup), false);
  assert.equal(fs.existsSync(result.backupDirectory), true);
});

test('I05: a held legacy plugin replaces one quoted boolean and refuses an unsupported multiline edit', async t => {
  for (const key of ['"enabled"', "'enabled'", 'unsupported']) {
    const f = fixture(t); const config = path.join(f.homeDir, '.codex/config.toml'); fs.mkdirSync(path.dirname(config), { recursive: true });
    legacyStage(f.homeDir); json(f.catalog, { name: 'personal', plugins: [{ name: legacy, source: { source: 'local', path: `./plugins/${legacy}` } }] });
    const target = `${legacy}@personal`, original = `[plugins."${target}"]\n${key === 'unsupported' ? 'note = """\ninside string\n"""' : `${key} = true # keep`}\n`;
    fs.writeFileSync(config, original);
    const result = await main(['--codex'], { ...f.options, execute(app, args) { if (args[1] === 'remove') throw new Error('held fixture'); return '[]'; } });
    assert.equal(read(config), key === 'unsupported' ? original : original.replace('true', 'false'));
    if (key === 'unsupported') assert.equal(result.cleanupPending, true);
  }
});

test('PR03/PR08: private settings backup is bounded; similarly named unmanaged copies survive', t => {
  const f = fixture(t); const file = path.join(f.homeDir, 'settings.json');
  fs.writeFileSync(file, '{}\n', { mode: 0o600 }); const extra = `${file}.backup-00000000000000000-12345678-1234-4123-8123-123456789abc`; fs.writeFileSync(extra, 'keep');
  const a = writeJsonAtomic(file, { counter: 1 }); const b = writeJsonAtomic(file, { counter: 2 });
  assert.equal(a, b); assert.deepEqual(JSON.parse(read(b)), { counter: 1 }); assert.equal(read(extra), 'keep');
  assert.deepEqual(fs.readdirSync(path.dirname(b)).sort(), ['.bridge-installed', 'settings.json.previous']);
  if (process.platform !== 'win32') {
    for (const name of [path.dirname(b), file, b]) assert.equal(fs.statSync(name).mode & 0o077, 0);
  } else {
    // The fixture sibling inherits the same access as the original settings. A replacement may not add a principal.
    const program = "$me=[Security.Principal.WindowsIdentity]::GetCurrent().User; $allowed=@((Get-Acl -LiteralPath $env:FIXTURE_ORIGINAL).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object AccessControlType -eq 'Allow' | ForEach-Object { $_.IdentityReference.Value }); foreach($r in (Get-Acl -LiteralPath $env:FIXTURE_REPLACEMENT).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin $allowed) {exit 1} };foreach($r in (Get-Acl -LiteralPath $env:FIXTURE_BACKUP).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference -ne $me) {exit 2} };exit 0";
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', program], { env: { ...process.env, FIXTURE_ORIGINAL: extra, FIXTURE_REPLACEMENT: file, FIXTURE_BACKUP: b }, windowsHide: true, stdio: 'ignore', timeout: 15000 });
    assert.equal(result.status, 0, 'Replacement does not grant another principal; backup grants only the fixture user.');
  }
});

test('a failed install preserves an intervening edit inside the stage and identifies the incomplete rollback', async t => {
  const f = fixture(t), module = path.join(f.stage, 'scripts/mcp.mjs');
  await assert.rejects(main(['--claude'], { ...f.options, execute(app, args) {
    if (args[1] === 'install') { fs.writeFileSync(module, 'local changes'); throw Error('refusal'); }
    return '[]';
  } }), /Rollback could not finish/);
  assert.equal(read(module), 'local changes');
});

test('subsequent installations never prune backup files with locally edited runtime content', async t => {
  // A one-byte edit keeps the size, so only the byte comparison can tell the backup from installer output.
  const f = fixture(t), module = path.join(f.stage, 'scripts/mcp.mjs'); await main(['--prepare-only'], f.options);
  const edited = fs.readFileSync(module); edited[0] ^= 1; fs.writeFileSync(module, edited);
  const { backupDirectory } = await main(['--prepare-only'], f.options);
  await main(['--prepare-only'], f.options);
  assert.deepEqual(fs.readFileSync(path.join(backupDirectory, 'scripts/mcp.mjs')), edited);
});

for (const failed of ['marketplace', 'plugin']) test(`rollback inspects a Claude ${failed} registration written just before a CLI error`, async t => {
  const f = fixture(t); let market = false, plugin = false;
  const registered = { name: 'multi-agent-local', source: { source: 'directory', path: f.stage } };
  const selector = `${PLUGIN_NAME}@multi-agent-local`;
  await assert.rejects(main(['--claude'], { ...f.options, execute(app, args) {
    if (args[0] === '--version') return '1';
    if (args[1] === 'marketplace') {
      if (args[2] === 'list') return JSON.stringify(market ? [registered] : []);
      if (args[2] === 'add') { market = true; if (failed === 'marketplace') throw Error('refusal after mutation'); }
      if (args[2] === 'remove') market = false;
    } else if (args[1] === 'list') return JSON.stringify(plugin ? [{ id: selector, scope: 'user' }] : []);
    else if (args[1] === 'install') { plugin = true; throw Error('refusal after mutation'); }
    else if (args[1] === 'uninstall') plugin = false;
    return '{}';
  } }), failed === 'marketplace' ? /claude plugin marketplace add failed/ : /claude plugin install failed/);
  assert.deepEqual([market, plugin], [false, false]); assert.equal(fs.existsSync(f.stage), false);
});

test('rollback removes only its own catalog row after another writer adds an unrelated row', async t => {
  const f = fixture(t), keep = { name: 'new-unrelated' };
  await assert.rejects(main([], { ...f.options, execute(app, args) {
    if (app === 'claude' && args[1] === 'install') { const catalog = JSON.parse(read(f.catalog)); catalog.plugins.push(keep); json(f.catalog, catalog); throw Error('refusal'); }
    return '[]';
  } }), /claude plugin install failed/);
  assert.deepEqual(JSON.parse(read(f.catalog)).plugins, [keep]); assert.equal(fs.existsSync(f.stage), false);
});

test('an old marketplace name on a different source cannot retire user registrations', async t => {
  const f = fixture(t), foreign = path.join(f.homeDir, 'user-authored'); fs.mkdirSync(foreign);
  const result = await main(['--claude'], { ...f.options, execute(app, args) {
    f.calls.push([app, ...args]);
    if (args[1] === 'list') return JSON.stringify([{ id: `${legacy}@user-catalog`, scope: 'user' }]);
    if (args[1] === 'marketplace' && args[2] === 'list') return JSON.stringify([{ name: 'codex-claude-desktop-local', source: { source: 'directory', path: foreign } }]);
    return '[]';
  } });
  assert.equal(result.cleanupPending, true); assert.equal(f.calls.some(args => args.includes('uninstall') || args.includes('remove')), false);
});

test('Windows stages and their backups do not inherit a shared plugins-folder reader', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t), parent = path.dirname(f.stage); fs.mkdirSync(parent);
  assert.equal(spawnSync('icacls.exe', [parent, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { stdio: 'ignore', windowsHide: true }).status, 0);
  await main(['--prepare-only'], f.options); const { backupDirectory } = await main(['--prepare-only'], f.options);
  const program = "$me=[Security.Principal.WindowsIdentity]::GetCurrent().User;foreach($file in @($env:FIXTURE_NOW,$env:FIXTURE_OLD)){foreach($r in (Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference -ne $me){exit 2}}};exit 0";
  const file = dir => path.join(dir, 'config/mcp-source.json');
  assert.equal(spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',program], { env: { ...process.env, FIXTURE_NOW: file(f.stage), FIXTURE_OLD: file(backupDirectory) }, stdio: 'ignore', windowsHide: true }).status, 0);
});
