import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, installApplications, migrateLegacyInstallation, prepareInstallation, parseToml, CLAUDE_SEND_PERMISSION, PLUGIN_NAME } from '../scripts/install.mjs';
import { legacyStage } from './fixtures/legacy-stage.mjs';

// Updates over an existing installation: fake application CLIs in a temporary home, never a real profile.
const root = path.resolve(import.meta.dirname, '..');
const id = `${PLUGIN_NAME}@personal`;
const read = file => fs.readFileSync(file, 'utf8');
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const mutations = calls => calls.filter(([, command, action, verb]) => command === 'plugin' && (action === 'marketplace' ? verb !== 'list' : action !== 'list'));
function copyTree(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name), target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else { fs.mkdirSync(to, { recursive: true }); fs.copyFileSync(source, target); }
  }
}
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-install-update-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const config = path.join(homeDir, '.codex', 'config.toml'), stage = path.join(homeDir, 'plugins', PLUGIN_NAME);
  const catalog = path.join(homeDir, '.agents', 'plugins', 'marketplace.json');
  const calls = [], logs = [], state = { codex: new Set(), claude: [], failClaude: false };
  const execute = (app, args) => {
    calls.push([app, ...args]);
    if (args[0] === '--version') return '1';
    if (app === 'codex') {
      // Like Codex: add turns an existing registration on and gives a new one its own table.
      const selector = args[2], text = fs.existsSync(config) ? read(config) : '';
      if (args[1] === 'add' && state.codex.has(selector)) write(config, text.replace('enabled = false', 'enabled = true'));
      else if (args[1] === 'add') { state.codex.add(selector); write(config, `${text}\n[plugins."${selector}"]\nenabled = true\n`); }
      else if (args[1] === 'remove') { state.codex.delete(selector); write(config, text.replace(`\n[plugins."${selector}"]\nenabled = true\n`, '')); }
      return '{}';
    }
    if (args[1] === 'list') return JSON.stringify(state.claude);
    if (args[1] === 'marketplace') return args[2] === 'list' ? '[]' : '{}';
    if (args[1] === 'install' && state.failClaude) throw new Error('late refusal fixture');
    return '{}';
  };
  return { homeDir, config, stage, catalog, calls, logs, state, options: { homeDir, env: {}, log: text => logs.push(text), execute } };
}

test('TOML reader finds registrations in every TOML form and refuses what it cannot read', () => {
  const plugins = text => Object.keys(parseToml(text).plugins ?? {});
  for (const [text, expected] of [
    [`[ plugins . "${id}" ]\nenabled = true\n`, [id]],
    [`[plugins]\n"${id}".enabled = false\n`, [id]],
    [`plugins."${id}" = { enabled = true }\r\n`, [id]],
    [`﻿[plugins.'${id}'.extra] # comment\nx = 1\n`, [id]],
    [`notes = """\n[plugins."${id}"]\n"""\n[plugins."other@m"]\n`, ['other@m']],
    [`notes = '''\n[plugins.'x@y']'''\nlist = [\n  "a", # comment\n  [1, 2.5e3, 0x1F],\n]\nwhen = 1979-05-27 07:32:00Z\n"key \\" q" = """\\u00e9\\\n   tail"""\n[[servers]]\nname = "a"\n[servers.env]\nA = "b"\n[[servers]]\n`, []],
  ]) assert.deepEqual(plugins(text), expected, text);
  for (const text of [`[plugins."${id}"\nenabled = true\n`, '[a]\n[a]\n', 'a = 1\na = 2\n', 'a = {\n}\n', 'a = 1 b = 2\n',
    'a = "open\n', 'a = 07\n', 'a = { b = 1 }\n[a.c]\n', '[a]\nb.c = 1\n[a.b]\n', 'a = [1]\n[[a]]\n', 'a = """x""""""\n']) {
    assert.throws(() => parseToml(text), /^Error: line \d+:/, text);
  }
});

for (const [form, prior] of [
  ['spaced header', `[ plugins . "${id}" ]\nenabled = true\n`],
  ['dotted key under [plugins]', `[plugins]\n"${id}".enabled = true\n`],
  ['inline table', `plugins."${id}" = { enabled = true }\n`],
]) test(`IU01: a late failure keeps a prior Codex registration written as a ${form}`, async t => {
  const f = fixture(t); write(f.config, prior); f.state.codex.add(id); f.state.failClaude = true;
  await assert.rejects(main([], f.options), /claude plugin install failed/);
  assert.equal(f.calls.some(([app, , action]) => app === 'codex' && action === 'remove'), false);
  assert.ok(read(f.config).includes(id)); assert.equal(fs.existsSync(f.stage), false);
});

test('IU01: a header inside a string is not a registration, so compensation removes the one this run added', async t => {
  const f = fixture(t); write(f.config, `notes = """\n[plugins."${id}"]\n"""\n`); f.state.failClaude = true;
  await assert.rejects(main([], f.options), /claude plugin install failed/);
  assert.equal(f.calls.filter(([app, , action]) => app === 'codex' && action === 'remove').length, 1);
  assert.equal(f.state.codex.size, 0);
});

test('IU01: an unreadable Codex configuration stops the installer before any change', async t => {
  for (const text of [`[plugins."${id}"\nenabled = true\n`, `plugins = {\n  "${id}" = { enabled = true }\n}\n`]) {
    const f = fixture(t); write(f.config, text);
    await assert.rejects(main([], f.options), /Cannot read the Codex configuration .* changed nothing/);
    assert.deepEqual(mutations(f.calls), []); assert.equal(fs.existsSync(f.stage), false); assert.equal(fs.existsSync(f.catalog), false);
    assert.equal(read(f.config), text);
  }
});

test('Codex rejects malformed plugin tables without exposing their TOML keys', async t => {
  const f = fixture(t);
  for (const value of ['false', '{ enabled = "yes" }']) {
    write(f.config, `[plugins]\n"private-market-name" = ${value}\n`);
    await assert.rejects(main(['--codex'], f.options), error =>
      /Cannot read the Codex configuration.*plugin table/.test(error.message) && !error.message.includes('private-market-name'));
  }
  assert.deepEqual(mutations(f.calls), []);
});

test('Codex and Antigravity reject relative binary overrides before staging or launching a client', async t => {
  for (const key of ['MULTI_AGENT_BRIDGE_CODEX_BIN', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN']) {
    const f = fixture(t);
    await assert.rejects(main(['--codex'], { ...f.options, env: { [key]: './local-cli' } }), /local absolute path/);
    assert.deepEqual(f.calls, []);
    assert.equal(fs.existsSync(f.stage), false);
  }
});

test('Codex installation uses the explicitly selected executable without a Codex on PATH', async t => {
  const f = fixture(t), preload = path.join(f.homeDir, 'cli.cjs'), mark = path.join(f.homeDir, 'called');
  write(preload, `if (process.argv.includes('add')) require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'yes'); process.exit(0);`);
  const env = { PATH: f.homeDir, SystemRoot: process.env.SystemRoot, HOME: f.homeDir, USERPROFILE: f.homeDir,
    CODEX_HOME: path.dirname(f.config), MULTI_AGENT_BRIDGE_CODEX_BIN: process.execPath,
    NODE_OPTIONS: `--require="${preload.split(path.sep).join('/')}"` };
  await main(['--codex'], { homeDir: f.homeDir, env, log() {} });
  assert.equal(read(mark), 'yes');
});

test('IU01: native loader rejection of a scalar stops the install before staging', async t => {
  const f = fixture(t); write(f.config, 'when = 2026-13-40\n');
  const execute = (app, args) => { if (app === 'codex' && args.join(' ') === 'features list') throw new Error('invalid date'); return f.options.execute(app, args); };
  await assert.rejects(main([], { ...f.options, execute }), /Codex could not validate.*Nothing was changed.*codex features list/);
  assert.deepEqual(mutations(f.calls), []); assert.equal(fs.existsSync(f.stage), false);
});

test('IU02: disabled Codex update refuses before any mutation, even transient enablement', async t => {
  const f = fixture(t), prior = `[plugins."${id}"]\nenabled = false # my choice\n`;
  write(f.config, prior); f.state.codex.add(id);
  await assert.rejects(main([], f.options), /would turn it on.*--claude/);
  assert.equal(read(f.config), prior); assert.deepEqual(mutations(f.calls), []); assert.equal(fs.existsSync(f.stage), false);
});

test('IU02: a Claude-only rollback leaves a disabled Codex bridge alone', async t => {
  const f = fixture(t), prior = `[plugins."${id}"]\nenabled = false\n`;
  write(f.config, prior); f.state.codex.add(id); f.state.failClaude = true;
  await assert.rejects(main(['--claude'], f.options), /claude plugin install failed/);
  assert.equal(read(f.config), prior); assert.equal(f.calls.some(([app]) => app === 'codex'), false);
});

test('IU03: a Codex cache with files no installer stage holds stops the update before any change', async t => {
  const f = fixture(t); await main(['--codex', '--prepare-only'], f.options);
  const version = JSON.parse(read(path.join(f.stage, 'package.json'))).version, staged = read(path.join(f.stage, 'package.json'));
  write(f.config, `[plugins."${id}"]\nenabled = true\n`); f.state.codex.add(id);
  const cache = path.join(f.homeDir, '.codex', 'plugins', 'cache', 'personal', PLUGIN_NAME, version), note = path.join(cache, 'user-note.txt');
  copyTree(f.stage, cache); write(note, 'mine');
  // A user copy (even identical to the cache) is not an installer backup.
  copyTree(cache, path.join(path.dirname(f.stage), `.${PLUGIN_NAME}.backup-manual`));
  f.calls.length = 0;
  await assert.rejects(main(['--codex'], f.options), /differs from every installer stage.*Nothing was changed.*move the folder out of the Codex cache/s);
  assert.deepEqual(mutations(f.calls), []); assert.equal(read(note), 'mine'); assert.equal(read(path.join(f.stage, 'package.json')), staged);
  fs.rmSync(note); await main(['--codex'], f.options);
  assert.ok(f.calls.some(([app, , action]) => app === 'codex' && action === 'add'), 'an exact copy of a stage is ours to replace');
});

test('IU03: compensation preserves cache edits made after a successful native add', async t => {
  const f = fixture(t); let note;
  const execute = (app, args) => {
    if (app === 'claude' && args[1] === 'install') {
      note = path.join(f.homeDir, '.codex', 'plugins', 'cache', 'personal', PLUGIN_NAME, 'new-version', 'mine');
      write(note, 'keep'); throw new Error('late refusal');
    }
    return f.options.execute(app, args);
  };
  await assert.rejects(main([], { ...f.options, execute }), /Rollback could not finish.*cache was left alone.*move the folder/);
  assert.equal(read(note), 'keep'); assert.equal(f.calls.some(([app, , action]) => app === 'codex' && action === 'remove'), false);
});

test('IU04: another enabled Claude or Codex registration of the bridge is named with its switch step before any change', async t => {
  const claude = fixture(t); claude.state.claude = [{ id: `${PLUGIN_NAME}@keeveeg`, scope: 'user', enabled: true }];
  await assert.rejects(main(['--claude'], claude.options), new RegExp(`Claude has ${PLUGIN_NAME}@keeveeg \\(user scope\\).*claude plugin uninstall ${PLUGIN_NAME}@keeveeg --scope user`));
  assert.deepEqual(mutations(claude.calls), []); assert.equal(fs.existsSync(claude.stage), false);
  claude.state.claude[0].enabled = false; await main(['--claude'], claude.options);
  const codex = fixture(t); write(codex.config, `[plugins."${PLUGIN_NAME}@keeveeg"]\nenabled = true\n`);
  await assert.rejects(main(['--codex'], codex.options), new RegExp(`Codex has ${PLUGIN_NAME}@keeveeg turned on.*codex plugin remove ${PLUGIN_NAME}@keeveeg`));
  assert.deepEqual(mutations(codex.calls), []); assert.equal(fs.existsSync(codex.catalog), false);
  write(codex.config, `[plugins."${PLUGIN_NAME}@keeveeg"]\nenabled = false\n`); await main(['--codex'], codex.options);
});

test('IU04: a project-scoped source is checked inside its project, not inferred from the home directory', async t => {
  const f = fixture(t), projectPath = path.join(f.homeDir, 'project');
  const row = { id: `${PLUGIN_NAME}@other`, projectPath, scope: 'project', enabled: false };
  f.state.claude = [row]; let projectEnabled = true;
  const execute = (app, args, options) => options?.cwd === projectPath ? JSON.stringify([{ ...row, enabled: projectEnabled }]) : f.options.execute(app, args);
  await assert.rejects(main(['--claude'], { ...f.options, execute }), /Claude has multi-agent-bridge \(project scope\) turned on.*--scope project/);
  assert.deepEqual(mutations(f.calls), []); assert.equal(fs.existsSync(f.stage), false);
  projectEnabled = false; await main(['--claude'], { ...f.options, execute });
});

function hook(t, name, replacement) {
  const original = fs[name]; fs[name] = replacement(original); t.after(() => { fs[name] = original; });
}
const busy = () => Object.assign(new Error('EBUSY fixture'), { code: 'EBUSY' });

test('Codex never compensates a registration that appeared before plugin add', t => {
  const f = fixture(t), undoNew = [], restorePrior = [];
  write(f.config, '');
  const disabled = `[plugins."${id}"]\nenabled = false\n`;
  let reads = 0;
  hook(t, 'readFileSync', original => (file, ...args) => {
    if (file === f.config && ++reads === 2) write(f.config, disabled);
    return original(file, ...args);
  });
  assert.throws(() => installApplications({ codex: true, marketplaceName: 'personal' },
    { ...f.options, undoNew, restorePrior }), /turned off/);
  for (const undo of undoNew) undo();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(restorePrior, []);
  assert.equal(read(f.config), disabled);
});

test('Codex compensation leaves registrations edited after plugin add alone', t => {
  for (const edit of ['enabled = false', 'enabled = true\nlocal = "keep"']) {
    const f = fixture(t), undoNew = [];
    installApplications({ codex: true, marketplaceName: 'personal' }, { ...f.options, undoNew });
    const edited = `[plugins."${id}"]\n${edit}\n`;
    write(f.config, edited);
    assert.throws(undoNew[0], /registration.*changed/);
    assert.deepEqual(mutations(f.calls).map(call => call[2]), ['add']);
    assert.equal(read(f.config), edited);
  }
});

test('Codex compensates a partial plugin add only when its new table still matches', t => {
  const f = fixture(t), undoNew = [];
  const execute = (app, args) => {
    f.options.execute(app, args);
    if (args[1] === 'add') throw new Error('partial add');
  };
  assert.throws(() => installApplications({ codex: true, marketplaceName: 'personal' },
    { ...f.options, execute, undoNew }), /partial add/);
  undoNew[0]();
  assert.deepEqual(mutations(f.calls).map(call => call[2]), ['add', 'remove']);
  assert.equal(f.state.codex.size, 0);
});

for (const timing of ['rename retry', 'after move', 'cleanup retry']) {
  test(`Stage rollback preserves concurrent edits on all providers during ${timing}`, t => {
    const f = fixture(t);
    const staged = prepareInstallation({ homeDir: f.homeDir, env: {}, antigravity: true, opencode: true,
      liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 } });
    const destinations = new Set([staged.destination, staged.antigravityDestination, staged.opencodeDestination]);
    const moved = new Set(), edits = new Set();
    const edit = dir => {
      edits.add(dir);
      write(path.join(dir, 'scripts/mcp.mjs'), 'keep my changes');
    };
    hook(t, 'renameSync', original => (from, to) => {
      if (!destinations.has(from)) return original(from, to);
      if (timing === 'rename retry' && !edits.has(from)) { edit(from); throw busy(); }
      original(from, to);
      moved.add(to);
      if (timing === 'after move') edit(to);
    });
    hook(t, 'unlinkSync', original => target => {
      if (timing === 'cleanup retry') {
        const dir = [...moved].find(rootDir => path.resolve(String(target)) === path.resolve(rootDir, 'scripts/mcp.mjs'));
        if (dir && !edits.has(dir)) { edit(dir); throw busy(); }
      }
      return original(target);
    });
    assert.throws(() => staged.undo(), /stage changed/);
    assert.equal(edits.size, 3);
    for (const dir of edits) assert.equal(read(path.join(dir, 'scripts/mcp.mjs')), 'keep my changes');
  });
}

test('IU05: a temporary-file cleanup error after the catalog is published is not a failed installation', async t => {
  const f = fixture(t);
  hook(t, 'unlinkSync', original => file => { if (path.basename(String(file)).startsWith('marketplace.json.tmp-')) throw busy(); return original(file); });
  const prepared = await main(['--codex', '--prepare-only'], f.options);
  assert.equal(prepared.destination, f.stage); assert.ok(fs.existsSync(path.join(f.stage, 'package.json')));
  assert.ok(JSON.parse(read(f.catalog)).plugins.some(row => row.name === PLUGIN_NAME));
});

test('IU05: an error reported after publication removes the committed catalog with the stage', async t => {
  const f = fixture(t);
  hook(t, 'linkSync', original => (from, to) => { original(from, to); if (path.basename(String(to)) === 'marketplace.json') throw busy(); });
  await assert.rejects(main(['--codex', '--prepare-only'], f.options), error => /File operation failed \(EBUSY\)/.test(error.message) && !/Rollback could not finish/.test(error.message));
  assert.equal(fs.existsSync(f.catalog), false); assert.equal(fs.existsSync(f.stage), false);
});

test('IU05: when another writer changed the committed row, the failure reports an incomplete rollback', async t => {
  const f = fixture(t);
  hook(t, 'linkSync', original => (from, to) => {
    original(from, to);
    if (path.basename(String(to)) !== 'marketplace.json') return;
    const catalog = JSON.parse(read(to)); catalog.plugins[0].category = 'Edited'; fs.writeFileSync(to, JSON.stringify(catalog)); throw busy();
  });
  await assert.rejects(main(['--codex', '--prepare-only'], f.options), /File operation failed \(EBUSY\).*Rollback could not finish/);
  assert.equal(JSON.parse(read(f.catalog)).plugins[0].category, 'Edited');
});

test('IU05: a competing first publication with the same bridge row belongs to the other writer', async t => {
  const f = fixture(t); let external;
  hook(t, 'linkSync', original => (from, to) => {
    if (to === f.catalog) { const catalog = JSON.parse(read(from)); catalog.plugins.push({ name: 'other' }); external = JSON.stringify(catalog); write(to, external); }
    return original(from, to);
  });
  await assert.rejects(main(['--codex', '--prepare-only'], f.options), /EEXIST/);
  assert.equal(read(f.catalog), external); assert.equal(fs.existsSync(f.stage), false);
});

test('IU05: failed restore reports incomplete rollback and the next install detects the missing stage', async t => {
  const f = fixture(t); await main(['--codex', '--prepare-only'], f.options);
  hook(t, 'renameSync', original => (from, to) => { if (to === f.stage) throw new Error('rename denied'); return original(from, to); });
  await assert.rejects(main(['--codex', '--prepare-only'], f.options), /Publishing the staged bridge failed.*Rollback could not finish.*preserved predecessor/);
  assert.equal(fs.existsSync(f.stage), false);
  await assert.rejects(main(['--codex', '--prepare-only'], f.options), /stage is missing.*backup.*interrupted.*move the intended predecessor/);
});

test('IU06: the 1.1.0 release notes preserve the upgrade instructions for older servers', () => {
  const notes = read(path.join(root, 'docs/releases/v1.1.0.md'));
  assert.match(notes, /1\.0\.0[–-]1\.0\.2[^\n]*(?:quit|stop)[^\n]*before/i);
  assert.match(notes, /(?:not sure|unknown|don't know)[^\n]*(?:quit|stop)/i);
});

// Clients that load the stage as the native ones do: Codex keeps one cached copy named by its version and replaces it
// on add. Claude copies each version it installs and lists the version and the copy; with inPlace it loads the stage
// folder itself and also lists that folder and the version it finds there, as Claude Code does for a local-path marketplace.
function clientFixture(t, codexMarket = 'personal') {
  const f = fixture(t), market = 'multi-agent-local', selector = `${PLUGIN_NAME}@${market}`;
  const codexCache = path.join(f.homeDir, '.codex', 'plugins', 'cache', codexMarket, PLUGIN_NAME);
  const claudeCache = path.join(f.homeDir, '.claude', 'plugins', 'cache', market, PLUGIN_NAME);
  const c = { claude: null, refuse: false, onRefuse: null, inPlace: false };
  const staged = () => JSON.parse(read(path.join(f.stage, 'package.json'))).version;
  const execute = (app, args) => {
    f.calls.push([app, ...args]);
    if (args[0] !== 'plugin') return '1';
    const [, action, verb] = args;
    if (app === 'codex') {
      fs.rmSync(codexCache, { recursive: true, force: true });
      if (action === 'add') { copyTree(f.stage, path.join(codexCache, staged())); write(f.config, `[plugins."${PLUGIN_NAME}@${codexMarket}"]\nenabled = true\n`); }
      else write(f.config, '');
      return '{}';
    }
    if (action === 'marketplace') return verb === 'list' ? JSON.stringify(c.claude ? [{ name: market, source: { source: 'directory', path: f.stage } }] : []) : '{}';
    if (action === 'list') return JSON.stringify(c.claude ? [{ id: selector, scope: 'user', enabled: true, ...c.claude,
      ...(c.inPlace && fs.existsSync(f.stage) ? { readFromFolder: f.stage, folderVersion: staged() } : {}) }] : []);
    if (action === 'install' || action === 'update') {
      const version = staged(), installPath = path.join(claudeCache, version.replace('+', '-'));
      if (!fs.existsSync(installPath)) copyTree(f.stage, installPath);
      c.claude = { version, installPath };
      // A permission conflict that appears after Claude took the new build: the installer's last step refuses.
      if (c.refuse) { c.refuse = false; c.onRefuse?.(); write(path.join(f.homeDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [CLAUDE_SEND_PERMISSION] } })); }
    }
    return '{}';
  };
  const options = { ...f.options, execute };
  // Both clients run an older build: an installer stage whose files differ from this source, as a released version's do.
  const installOlder = async () => {
    await main(['--prepare-only'], options);
    const original = staged(), older = '1.0.6+codex.20000101000000000';
    for (const name of ['package.json', 'config/plugin-source.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
      const file = path.join(f.stage, name); write(file, read(file).replaceAll(original, older));
    }
    fs.appendFileSync(path.join(f.stage, 'scripts', 'mcp.mjs'), '\n// older build\n');
    execute('codex', ['plugin', 'add', id, '--json']); execute('claude', ['plugin', 'install', selector, '--scope', 'user', '--json']);
    return staged();
  };
  const retained = version => fs.readdirSync(path.dirname(f.stage)).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`))
    .map(name => path.join(path.dirname(f.stage), name)).find(dir => JSON.parse(read(path.join(dir, 'package.json'))).version === version);
  return { ...f, c, options, codexCache, staged, installOlder, retained, codexRuns: () => fs.readdirSync(codexCache) };
}
const plainFailure = error => /already matches the outbound bridge tool/.test(error.message) && !/Version rollback|unverified|Rollback could not finish/.test(error.message);
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('R3I01: a late refusal after --prepare-only returns both clients to the build they ran, not to the prepared stage', async t => {
  const f = clientFixture(t), older = await f.installOlder();
  await main(['--prepare-only'], f.options);
  const prepared = f.staged(), backup = f.retained(older);
  assert.notEqual(prepared, older); assert.deepEqual(f.codexRuns(), [older]);
  f.c.refuse = true;
  await assert.rejects(main([], f.options), plainFailure);
  assert.deepEqual(f.codexRuns(), [older]); assert.equal(f.c.claude.version, older);
  assert.equal(f.staged(), prepared, 'the installed stage is the one this run found');
  assert.equal(f.retained(older), backup, 'the older build is back in its own backup folder');
  assert.equal(f.calls.some(([app, , action]) => app === 'codex' && action === 'remove'), false);
});

test('R3I01: after a Claude-only update, a late refusal returns each client to its own build', async t => {
  const f = clientFixture(t), older = await f.installOlder();
  write(f.config, read(f.config).replace('enabled = true', 'enabled = false'));
  await main(['--claude'], f.options);
  const claudeBuild = f.staged();
  assert.equal(f.c.claude.version, claudeBuild); assert.deepEqual(f.codexRuns(), [older]);
  write(f.config, read(f.config).replace('enabled = false', 'enabled = true'));
  f.c.refuse = true;
  await assert.rejects(main([], f.options), plainFailure);
  assert.deepEqual(f.codexRuns(), [older]); assert.equal(f.c.claude.version, claudeBuild); assert.equal(f.staged(), claudeBuild);
});

// R5G02: stages of one release differ only by their stamp, but Codex's cache fence needs the exact stage it runs.
const turnCodex = (f, on) => write(f.config, read(f.config).replace(`enabled = ${!on}`, `enabled = ${on}`));
for (const repeat of [['--claude'], ['--prepare-only']]) {
  test(`R5G02: repeated ${repeat[0]} runs keep the exact stage a turned-off Codex still runs; re-enabled, a normal update succeeds`, async t => {
    const f = clientFixture(t);
    await main([], f.options); const a = f.staged();
    assert.deepEqual(f.codexRuns(), [a]);
    turnCodex(f, false);
    const builds = [];
    for (let run = 0; run < 3; run++) { await main(repeat, f.options); builds.push(f.staged()); }
    assert.equal(new Set([a, ...builds]).size, 4, 'each run stamps a new build of the same release');
    assert.deepEqual(f.codexRuns(), [a]); assert.match(read(f.config), /enabled = false/);
    assert.ok(f.retained(a), 'the build in the untouched Codex cache is kept');
    assert.ok(f.retained(builds[1]), 'the newest backup is kept'); assert.equal(f.retained(builds[0]), undefined, 'retention stays bounded');
    turnCodex(f, true);
    await main([], f.options); const updated = f.staged();
    assert.deepEqual(f.codexRuns(), [updated]); assert.equal(f.c.claude.version, updated);
    assert.equal(f.retained(a), undefined, 'once Codex runs the new build, its old stage is no longer needed');
  });
}

test('R5G02: after Claude-only updates, a late refusal on the re-enabled update still returns Codex to its exact build', async t => {
  const f = clientFixture(t);
  await main([], f.options); const a = f.staged();
  turnCodex(f, false);
  await main(['--claude'], f.options); await main(['--claude'], f.options);
  const claudeBuild = f.staged(), backup = f.retained(a);
  turnCodex(f, true);
  f.c.refuse = true;
  await assert.rejects(main([], f.options), plainFailure);
  assert.deepEqual(f.codexRuns(), [a]); assert.equal(f.c.claude.version, claudeBuild); assert.equal(f.staged(), claudeBuild);
  assert.equal(f.retained(a), backup, 'the exact build is back in its own backup folder');
  fs.unlinkSync(path.join(f.homeDir, '.claude', 'settings.json'));
  await main([], f.options); assert.deepEqual(f.codexRuns(), [f.staged()]);
});

// Retention looks for the cached copy under every marketplace name, so a catalog that is away or renamed cannot hide it.
for (const repeat of [['--claude'], ['--prepare-only']]) {
  test(`R5G02: with the catalog away, repeated ${repeat[0]} runs keep the stage Codex runs under another marketplace name`, async t => {
    const f = clientFixture(t, 'mine');
    write(f.catalog, JSON.stringify({ name: 'mine', plugins: [] }));
    await main([], f.options); const a = f.staged(), catalog = read(f.catalog);
    assert.deepEqual(f.codexRuns(), [a]);
    turnCodex(f, false); fs.rmSync(f.catalog);
    for (let run = 0; run < 3; run++) await main(repeat, f.options);
    assert.ok(f.retained(a), 'the build in the untouched Codex cache is kept'); assert.deepEqual(f.codexRuns(), [a]);
    write(f.catalog, catalog); turnCodex(f, true);
    await main([], f.options); assert.deepEqual(f.codexRuns(), [f.staged()]);
  });
}

test('R5G02: when the Codex cache or a backup cannot be read in full, preparation keeps every backup', async t => {
  for (const unknown of ['unreadable cache', 'linked copy', 'dangling cache link', 'unreadable backup']) {
    await t.test(unknown, async sub => {
      const f = clientFixture(sub);
      await main([], f.options); const a = f.staged();
      turnCodex(f, false);
      await main(['--claude'], f.options); const b = f.staged();
      await main(['--claude'], f.options); const c = f.staged();
      if (unknown === 'unreadable cache') hook(sub, 'readdirSync', original => (dir, ...rest) => {
        if (path.resolve(String(dir)) === path.resolve(f.codexCache)) throw Object.assign(new Error('EACCES fixture'), { code: 'EACCES' });
        return original(dir, ...rest);
      });
      else if (unknown === 'linked copy') {
        const elsewhere = path.join(f.homeDir, 'elsewhere'); fs.renameSync(path.join(f.codexCache, a), elsewhere);
        fs.symlinkSync(elsewhere, path.join(f.codexCache, a), process.platform === 'win32' ? 'junction' : 'dir');
      } else if (unknown === 'dangling cache link') {
        // The cache's marketplace folder links to a drive that is not attached now.
        const marketFolder = path.dirname(f.codexCache); fs.renameSync(marketFolder, path.join(f.homeDir, 'detached'));
        fs.symlinkSync(path.join(f.homeDir, 'not-attached'), marketFolder, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        // The backup Codex runs passes the unchanged-stage check, then a transient denial hits the second byte read.
        const file = path.resolve(f.retained(a), 'scripts', 'mcp.mjs'); let reads = 0;
        hook(sub, 'readFileSync', original => (name, ...rest) => {
          if (typeof name === 'string' && path.resolve(name) === file && ++reads === 2) throw Object.assign(new Error('EACCES fixture'), { code: 'EACCES' });
          return original(name, ...rest);
        });
      }
      const before = f.calls.length;
      await main(['--claude'], f.options);
      assert.ok(f.retained(a) && f.retained(b) && f.retained(c), 'no backup is pruned while a dependency is unknown');
      assert.ok(f.logs.some(line => /backups were kept/.test(line)), f.logs.join('\n'));
      assert.match(read(f.config), /enabled = false/); assert.equal(f.calls.slice(before).some(([app]) => app === 'codex'), false, 'a turned-off Codex is not touched');
    });
  }
});

for (const [label, args] of [['changed during the run', []], ['removed before a Claude-only run', ['--claude']]]) {
  test(`R3I01: when the build a client ran has no verified copy left (${label}), the failure names each version and the recovery source`, async t => {
    const f = clientFixture(t), older = await f.installOlder();
    await main(['--prepare-only'], f.options);
    const prepared = f.staged(), backup = f.retained(older);
    let updated;
    if (args.length) fs.rmSync(backup, { recursive: true });
    f.c.onRefuse = () => { updated = f.staged(); if (!args.length) fs.appendFileSync(path.join(backup, 'scripts', 'mcp.mjs'), '// edited\n'); };
    f.c.refuse = true;
    const error = await main(args, f.options).then(() => assert.fail('the run must fail'), e => e);
    assert.match(error.message, /already matches the outbound bridge tool/); assert.doesNotMatch(error.message, /Rollback could not finish/);
    const changed = args.length ? ['Claude'] : ['Codex', 'Claude'];
    assert.match(error.message, /copy stage backups aside.*removes them by name.*newer or edited/i);
    for (const app of ['Codex', 'Claude']) {
      const note = new RegExp(`Version rollback did not complete for ${app}: before this run it loaded ${literal(older)}, and it now loads ${literal(updated)} at its next start\\. The installer kept no verified copy of ${literal(older)}; its recovery source is the \\d+\\.\\d+\\.\\d+ release package\\.`);
      if (changed.includes(app)) assert.match(error.message, note); else assert.doesNotMatch(error.message, new RegExp(`for ${app}:|${app}'s version`));
    }
    assert.equal(f.c.claude.version, updated); assert.equal(f.staged(), prepared);
    assert.deepEqual(f.codexRuns(), [args.length ? older : updated]);
  });
}

test('R3I01: Claude loading the stage in place keeps the stage it loaded, and Codex returns to its own build', async t => {
  const f = clientFixture(t); f.c.inPlace = true;
  const older = await f.installOlder();
  await main(['--prepare-only'], f.options);
  const prepared = f.staged();
  f.c.refuse = true;
  await assert.rejects(main([], f.options), plainFailure);
  assert.deepEqual(f.codexRuns(), [older]); assert.equal(f.staged(), prepared);
  assert.equal(f.c.claude.version, prepared, 'Claude is refreshed from the stage it loads, not from its older cached copy');
});

test('R4C01/R4C02: failed return of a retained build never refreshes Claude from it; the printed moves unblock the next update', async t => {
  const f = clientFixture(t), older = await f.installOlder();
  await main(['--claude'], f.options);
  const prepared = f.staged(), backup = f.retained(older);
  f.c.refuse = true; let updated; f.c.onRefuse = () => { updated = f.staged(); };
  hook(t, 'renameSync', original => (from, to) => { if (from === f.stage && to === backup) throw new Error('rename denied'); return original(from, to); });
  const failure = () => main([], f.options).then(() => assert.fail('the run must fail'), e => e.message);
  const error = await failure();
  assert.match(error, /Rollback could not finish.*could not return.*rename failed.*This run's stage remains in .* and the previous stage in /s);
  assert.equal(f.staged(), older); assert.deepEqual(f.codexRuns(), [older]);
  assert.equal(f.c.claude.version, updated, 'do not refresh Claude from the wrong build left in place');
  const predecessor = f.retained(prepared);
  assert.match(error, new RegExp(`for Claude: before this run it loaded ${literal(prepared)}.*it now loads ${literal(updated)}.*previous files remain in ${literal(path.basename(predecessor))}`));
  assert.doesNotMatch(error, /for Codex:/);
  fs.unlinkSync(path.join(f.homeDir, '.claude', 'settings.json')); // Resolve the original permission conflict.
  const stopped = await failure(), moves = /Move (.*?) to (.*?), where this installer recognizes it as a retained stage, then move (.*?) back to (.*?) and retry\./.exec(stopped);
  assert.ok(moves, stopped); assert.ok(!stopped.includes(f.homeDir));
  const [installed, retained, previous, restored] = moves.slice(1).map(label => {
    assert.match(label, /^~\/plugins\/[\w.-]+$/);
    return path.join(f.homeDir, label.slice(2));
  });
  assert.equal(installed, f.stage); assert.equal(previous, predecessor); assert.equal(restored, f.stage);
  fs.renameSync(installed, retained); fs.renameSync(previous, restored);
  await main([], f.options); assert.deepEqual(f.codexRuns(), [f.staged()]); assert.equal(f.c.claude.version, f.staged());
});

test('R4C01: an ordinary predecessor edited under the same stamp is preserved and is never fed to either client', async t => {
  const f = clientFixture(t); f.c.inPlace = true;
  const older = await f.installOlder(); let updated;
  f.c.refuse = true; f.c.onRefuse = () => { updated = f.staged(); fs.appendFileSync(path.join(f.retained(older), 'scripts/mcp.mjs'), '// late edit\n'); };
  const error = await main([], f.options).then(() => assert.fail('the run must fail'), e => e.message);
  assert.equal(f.staged(), older); assert.match(read(path.join(f.stage, 'scripts/mcp.mjs')), /late edit/);
  assert.match(error, new RegExp(`for Codex: before this run it loaded ${literal(older)}.*now loads ${literal(updated)}.*1\\.0\\.6 release package`));
  assert.match(error, new RegExp(`Claude's rollback is unverified: it now loads ${literal(older)}.*files could not be verified.*1\\.0\\.6 release package`));
  assert.deepEqual(f.codexRuns(), [updated]); assert.equal(f.c.claude.version, updated);
});

test('R4C01: an externally redirected Codex catalog is preserved but cannot refresh a client during rollback', async t => {
  const f = clientFixture(t), older = await f.installOlder(); let updated, addsAfterRedirect = 0;
  const source = './plugins/other-stage';
  const options = { ...f.options, execute(app, args) {
    if (app === 'codex' && args[1] === 'add' && JSON.parse(read(f.catalog)).plugins.find(row => row.name === PLUGIN_NAME)?.source.path === source) addsAfterRedirect++;
    return f.options.execute(app, args);
  } };
  f.c.refuse = true; f.c.onRefuse = () => { updated = f.staged(); const value = JSON.parse(read(f.catalog));
    value.plugins.find(row => row.name === PLUGIN_NAME).source.path = source; write(f.catalog, JSON.stringify(value)); };
  const msg = await main([], options).then(() => assert.fail('the run must fail'), e => e.message);
  assert.equal(addsAfterRedirect, 0); assert.equal(JSON.parse(read(f.catalog)).plugins.find(row => row.name === PLUGIN_NAME).source.path, source);
  assert.deepEqual(f.codexRuns(), [updated]); assert.equal(f.c.claude.version, older);
  assert.match(msg, new RegExp(`for Codex: before this run it loaded ${literal(older)}.*now loads ${literal(updated)}`));
});

test('R4C01: a redirected Claude marketplace cannot refresh from a different source during rollback', async t => {
  const f = clientFixture(t), older = await f.installOlder(); let updated, refreshes = 0;
  const options = { ...f.options, execute(app, args) {
    if (updated && app === 'claude') {
      if (args[1] === 'marketplace' && args[2] === 'list') return JSON.stringify([{ name: 'multi-agent-local', source: { source: 'directory', path: path.join(f.homeDir, 'other-source') } }]);
      if (args[1] === 'update') refreshes++;
    }
    return f.options.execute(app, args);
  } };
  f.c.refuse = true; f.c.onRefuse = () => { updated = f.staged(); };
  const msg = await main([], options).then(() => assert.fail('the run must fail'), e => e.message);
  assert.equal(refreshes, 0); assert.deepEqual(f.codexRuns(), [older]); assert.equal(f.c.claude.version, updated);
  assert.match(msg, /current Claude marketplace does not select the verified stage/);
});

test('R4C01: a failed early Codex add reports the in-place Claude build even before its CLI update starts', async t => {
  const f = clientFixture(t); f.c.inPlace = true; const older = await f.installOlder();
  const options = { ...f.options, execute(app, args) {
    if (app === 'codex' && args[1] === 'add') { fs.appendFileSync(path.join(f.stage, 'scripts/mcp.mjs'), '// preserved edit\n'); throw new Error('codex add failed'); }
    return f.options.execute(app, args);
  } };
  const msg = await main([], options).then(() => assert.fail('the run must fail'), e => e.message);
  assert.deepEqual(f.codexRuns(), [older]); assert.notEqual(f.staged(), older); assert.match(read(path.join(f.stage, 'scripts/mcp.mjs')), /preserved edit/);
  assert.match(msg, new RegExp(`for Claude: before this run it loaded ${literal(older)}.*now loads ${literal(f.staged())}.*previous files remain in ${literal(path.basename(f.retained(older)))}`));
});

test('R3I02: an installer lock on a volume without hard links names its folder and the volume requirement, not state recovery', async t => {
  const f = fixture(t), lock = path.join(f.homeDir, 'plugins', `.${PLUGIN_NAME}-install-lock`);
  hook(t, 'linkSync', original => (from, to) => { if (path.dirname(String(to)) === lock) throw Object.assign(new Error('ENOTSUP fixture'), { code: 'ENOTSUP' }); return original(from, to); });
  const error = await main(['--prepare-only'], f.options).then(() => assert.fail('the lock must refuse'), e => e);
  assert.ok(error.message.startsWith(`The installer cannot lock ${path.basename(lock)}: its volume does not support hard links`), error.message);
  assert.doesNotMatch(error.message, /bridge_doctor|state directory/);
  assert.equal(fs.existsSync(f.stage), false);
});

test('R3I02: installer and catalog locks left by a dead owner and a dead recovery owner name their folder and the installer recovery', async t => {
  const dead = 2_147_483_647;
  for (const [args, folder, guarded] of [
    [['--prepare-only'], home => path.join(home, 'plugins', `.${PLUGIN_NAME}-install-lock`), /check the staged files in .* and the personal catalog /],
    [['--codex', '--prepare-only'], home => path.join(home, '.agents', 'plugins', `.${PLUGIN_NAME}-marketplace-lock`), /check .*marketplace\.json, then/],
  ]) {
    const f = fixture(t), lock = folder(f.homeDir);
    write(path.join(lock, 'state.lock'), JSON.stringify({ pid: dead, token: 'dead-installer' }));
    write(path.join(lock, 'state.lock.recovery'), JSON.stringify({ pid: dead, token: 'dead-recovery' }));
    const error = await main(args, f.options).then(() => assert.fail('the lock must refuse'), e => e);
    assert.ok(error.message.startsWith(`The installer lock ${path.basename(lock)} was left by an installer that stopped`), error.message);
    assert.match(error.message, guarded);
    assert.ok(error.message.includes(`stop every bridge installer`) && error.message.includes(`then delete the folder ${path.basename(lock)} and run the installer again`), error.message);
    assert.doesNotMatch(error.message, /offline lock recovery steps|back up the complete state|Pin both apps|bridge_doctor/);
    assert.ok(fs.existsSync(path.join(lock, 'state.lock')) && fs.existsSync(path.join(lock, 'state.lock.recovery')), 'the guard is never broken automatically');
    assert.equal(fs.existsSync(f.stage), false); assert.deepEqual(mutations(f.calls), []);
  }
});

test('R10 C10 P2-2: installSelected propagates liveUpgrade to serveRetained renameDirectoryWithRetry and grantClaudeSendPermission', async t => {
  // 1. serveRetained respects liveUpgrade: { enabled: false } (fails on 1st EBUSY without retrying)
  //    and retries transient EBUSY when liveUpgrade: { enabled: true }.
  for (const enabled of [false, true]) {
    await t.test(`serveRetained liveUpgrade.enabled=${enabled}`, async sub => {
      const f = clientFixture(sub);
      const older = await f.installOlder();
      await main(['--claude'], f.options);
      const backup = f.retained(older);
      f.c.refuse = true;
      let serveAttempts = 0;
      let returnAttempts = 0;
      hook(sub, 'renameSync', original => (from, to) => {
        if (path.resolve(String(from)) === path.resolve(backup) && path.resolve(String(to)) === path.resolve(f.stage)) {
          serveAttempts++;
          if (serveAttempts === 1) throw Object.assign(new Error('serveRetained EBUSY'), { code: 'EBUSY' });
        } else if (path.resolve(String(from)) === path.resolve(f.stage) && path.resolve(String(to)) === path.resolve(backup)) {
          returnAttempts++;
          if (returnAttempts === 1) throw Object.assign(new Error('returnRetained EBUSY'), { code: 'EBUSY' });
        }
        return original(from, to);
      });
      const error = await main([], { ...f.options, liveUpgrade: { enabled } }).then(() => assert.fail('run must fail'), e => e);
      if (!enabled) {
        assert.equal(serveAttempts, 1, 'liveUpgrade.enabled=false must not retry serveRetained holder->destination rename');
        assert.equal(returnAttempts, 0);
        assert.match(error.message, /Rollback could not finish/);
      } else {
        assert.equal(serveAttempts, 2, 'liveUpgrade.enabled=true must retry transient serveRetained holder->destination EBUSY');
        assert.equal(returnAttempts, 2, 'liveUpgrade.enabled=true must retry transient serveRetained destination->holder EBUSY');
        assert.doesNotMatch(error.message, /Rollback could not finish/);
        assert.deepEqual(f.codexRuns(), [older]);
      }
    });
  }

  // 2. installSelected propagates liveUpgrade to grantClaudeSendPermission (enabled: false fails immediately on settings.json EBUSY).
  await t.test('grantClaudeSendPermission liveUpgrade.enabled=false', async sub => {
    const f = clientFixture(sub);
    const settingsPath = path.join(f.homeDir, '.claude', 'settings.json');
    let linkAttempts = 0;
    hook(sub, 'linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(settingsPath)) {
        linkAttempts++;
        throw Object.assign(new Error('settings publish EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    await assert.rejects(
      main(['--claude'], { ...f.options, liveUpgrade: { enabled: false, fileTimeoutMs: 500 } }),
      /EBUSY/,
    );
    assert.equal(linkAttempts, 1, 'liveUpgrade.enabled=false must reach grantClaudeSendPermission without retrying');
  });
});

test('R11 C10 P2-1 & P2-2: legacy catalog cleanup guards non-object/missing catalogs & parent links, forwards liveUpgrade to migrateLegacyInstallation, and guards checkAdd/migrate catalog plugins', async t => {
  const oldPlugin = 'codex-claude-desktop-bridge';
  const oldLocal = 'codex-claude-desktop-local';
  const oldPrefix = `mcp__plugin_${oldPlugin}_${oldPlugin}`;

  // 1. installSelected legacy Codex catalog cleanup guards missing (previous === null) and malformed JSON catalogs without TypeError.
  for (const [label, mutateCatalog, expectPending, expectPreserved] of [
    ['removed externally (previous === null)', file => fs.unlinkSync(file), false, null],
    ['replaced with JSON array', file => fs.writeFileSync(file, '[]\n'), true, '[]\n'],
    ['replaced with JSON null', file => fs.writeFileSync(file, 'null\n'), true, 'null\n'],
    ['replaced with non-array plugins', file => fs.writeFileSync(file, '{"plugins":"not-an-array"}\n'), true, '{"plugins":"not-an-array"}\n'],
  ]) {
    await t.test(`legacy catalog cleanup: ${label}`, async sub => {
      const f = fixture(sub);
      const origExecute = f.options.execute;
      const prepared = await main(['--codex'], {
        ...f.options,
        execute(app, args) {
          const out = origExecute(app, args);
          if (app === 'codex' && args[1] === 'add') mutateCatalog(f.catalog);
          return out;
        },
      });
      assert.equal(Boolean(prepared.cleanupPending), expectPending);
      if (expectPreserved !== null) {
        assert.equal(read(f.catalog), expectPreserved);
        assert.ok(f.logs.some(line => line.includes('The bridge marketplace entry changed externally and was preserved.')));
      } else {
        assert.equal(fs.existsSync(f.catalog), false);
      }
    });
  }

  // 2. installSelected legacy Codex catalog cleanup refuses symlinked .agents/plugins via checkAgentsParent without writing through it.
  await t.test('legacy catalog cleanup refuses symlinked .agents/plugins', async sub => {
    const f = fixture(sub);
    legacyStage(f.homeDir);
    write(f.catalog, JSON.stringify({
      name: 'personal',
      plugins: [{ name: oldPlugin, source: { source: 'local', path: `./plugins/${oldPlugin}` } }],
    }));
    const outsideDir = path.join(f.homeDir, 'outside-legacy-agents');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideCatalog = path.join(outsideDir, 'marketplace.json');
    const origExecute = f.options.execute;
    const prepared = await main(['--codex'], {
      ...f.options,
      execute(app, args) {
        const out = origExecute(app, args);
        if (app === 'codex' && args[1] === 'add') {
          fs.writeFileSync(outsideCatalog, read(f.catalog));
          fs.rmSync(path.dirname(f.catalog), { recursive: true, force: true });
          fs.symlinkSync(outsideDir, path.dirname(f.catalog), process.platform === 'win32' ? 'junction' : 'dir');
        }
        return out;
      },
    });
    assert.equal(prepared.cleanupPending, true);
    assert.ok(f.logs.some(line => line.includes('Refusing to replace a symbolic link.')));
    assert.ok(JSON.parse(read(outsideCatalog)).plugins.some(entry => entry.name === oldPlugin), 'must not modify marketplace.json through symlink');
  });

  // 3. installSelected propagates liveUpgrade to legacy catalog writeJsonAtomic, migrateClaudeSettings, and setCodexPluginEnabled.
  for (const enabled of [false, true]) {
    await t.test(`legacy cleanup liveUpgrade.enabled=${enabled}`, async sub => {
      const f = fixture(sub);
      const oldStageDir = legacyStage(f.homeDir);
      write(f.catalog, JSON.stringify({
        name: 'personal',
        plugins: [{ name: oldPlugin, source: { source: 'local', path: `./plugins/${oldPlugin}` } }],
      }));
      write(f.config, `[plugins."${oldPlugin}@personal"]\nenabled = true\n`);
      f.state.codex.add(`${oldPlugin}@personal`);
      const settingsPath = path.join(f.homeDir, '.claude', 'settings.json');
      write(settingsPath, JSON.stringify({
        permissions: { allow: [`${oldPrefix}__send_to_codex`, CLAUDE_SEND_PERMISSION] },
      }));

      let catalogRenameAttempts = 0;
      let settingsRenameAttempts = 0;
      let codexConfigRenameAttempts = 0;
      let legacyRemoveFailed = false;
      const origExecute = f.options.execute;
      const execute = (app, args) => {
        if (app === 'codex' && args[1] === 'remove' && args[2] === `${oldPlugin}@personal`) {
          legacyRemoveFailed = true;
          throw new Error('codex remove busy');
        }
        if (app === 'claude' && args[1] === 'list') {
          return JSON.stringify([{ id: `${oldPlugin}@${oldLocal}`, scope: 'user' }]);
        }
        if (app === 'claude' && args[1] === 'marketplace' && args[2] === 'list') {
          return JSON.stringify([{ name: oldLocal, source: { source: 'directory', path: oldStageDir } }]);
        }
        return origExecute(app, args);
      };

      let inLegacyPhase = false;
      hook(sub, 'renameSync', original => (from, to) => {
        const dest = path.resolve(String(to));
        if (inLegacyPhase && dest === path.resolve(f.config) && !String(from).endsWith('.prev')) {
          codexConfigRenameAttempts++;
          if (codexConfigRenameAttempts === 1) throw Object.assign(new Error('config.toml EBUSY'), { code: 'EBUSY' });
        }
        if (inLegacyPhase && dest === path.resolve(settingsPath) && !String(from).endsWith('.prev')) {
          settingsRenameAttempts++;
          if (settingsRenameAttempts === 1) throw Object.assign(new Error('settings.json EBUSY'), { code: 'EBUSY' });
        }
        if (inLegacyPhase && dest === path.resolve(f.catalog) && !String(from).endsWith('.prev')) {
          catalogRenameAttempts++;
          if (catalogRenameAttempts === 1) throw Object.assign(new Error('marketplace.json EBUSY'), { code: 'EBUSY' });
        }
        return original(from, to);
      });

      const prepared = await main([], {
        ...f.options,
        liveUpgrade: { enabled, fileTimeoutMs: 500 },
        execute(app, args) {
          const out = execute(app, args);
          if (app === 'claude' && args[1] === 'install') inLegacyPhase = true;
          return out;
        },
      });
      assert.equal(legacyRemoveFailed, true);
      if (!enabled) {
        assert.equal(codexConfigRenameAttempts, 1, 'setCodexPluginEnabled must not retry when liveUpgrade.enabled=false');
        assert.equal(prepared.cleanupPending, true);
      } else {
        assert.equal(codexConfigRenameAttempts, 2, 'setCodexPluginEnabled must retry transient EBUSY when liveUpgrade.enabled=true');
        assert.equal(settingsRenameAttempts, 2, 'migrateClaudeSettings must retry transient EBUSY when liveUpgrade.enabled=true');
        assert.match(read(f.config), /enabled = false/);
        assert.deepEqual(JSON.parse(read(settingsPath)).permissions.allow, [CLAUDE_SEND_PERMISSION]);
      }

      // Separately verify legacy catalog writeJsonAtomic retry with liveUpgrade (when legacy Codex plugin was removed cleanly).
      const f2 = fixture(sub);
      legacyStage(f2.homeDir);
      write(f2.catalog, JSON.stringify({
        name: 'personal',
        plugins: [{ name: oldPlugin, source: { source: 'local', path: `./plugins/${oldPlugin}` } }],
      }));
      let phase2 = false;
      catalogRenameAttempts = 0;
      const orig2 = f2.options.execute;
      hook(sub, 'renameSync', original => (from, to) => {
        if (phase2 && path.resolve(String(to)) === path.resolve(f2.catalog) && !String(from).endsWith('.prev')) {
          catalogRenameAttempts++;
          if (catalogRenameAttempts === 1) throw Object.assign(new Error('legacy catalog EBUSY'), { code: 'EBUSY' });
        }
        return original(from, to);
      });
      const prepared2 = await main(['--codex'], {
        ...f2.options,
        liveUpgrade: { enabled, fileTimeoutMs: 500 },
        execute(app, args) {
          const out = orig2(app, args);
          if (app === 'codex' && args[1] === 'add') phase2 = true;
          return out;
        },
      });
      if (!enabled) {
        assert.equal(catalogRenameAttempts, 1, 'legacy catalog cleanup must not retry when liveUpgrade.enabled=false');
        assert.equal(prepared2.cleanupPending, true);
      } else {
        assert.equal(catalogRenameAttempts, 2, 'legacy catalog cleanup must retry transient EBUSY when liveUpgrade.enabled=true');
        assert.deepEqual(JSON.parse(read(f2.catalog)).plugins.map(row => row.name), [PLUGIN_NAME]);
      }
    });
  }

  // 4. installApplications checkAdd (restoring) guards non-array catalog.plugins, null entries, and symlinked .agents/plugins & marketplacePath.
  for (const [label, tamper, expectedPattern] of [
    ['non-array catalog.plugins', file => fs.writeFileSync(file, '{"name":"personal","plugins":"bad"}\n'), /The current Codex marketplace does not select the verified stage\./],
    ['null element in catalog.plugins', file => fs.writeFileSync(file, '{"name":"personal","plugins":[null]}\n'), /The current Codex marketplace does not select the verified stage\./],
    ['symlinked .agents/plugins', (file, homeDir) => {
      const outsideDir = path.join(homeDir, 'outside-checkadd-agents');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'marketplace.json'), read(file));
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
      fs.symlinkSync(outsideDir, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
    }, /Refusing to replace a symbolic link\./],
    ['symlinked marketplacePath', (file, _homeDir, sub) => {
      hook(sub, 'lstatSync', original => (target, opts) => {
        if (path.resolve(String(target)) === path.resolve(file)) {
          return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
        }
        return original(target, opts);
      });
    }, /Refusing to replace a symbolic link\./],
  ]) {
    await t.test(`checkAdd restoring guard: ${label}`, async sub => {
      const f = clientFixture(sub);
      const older = await f.installOlder();
      f.c.refuse = true;
      f.c.onRefuse = () => tamper(f.catalog, f.homeDir, sub);
      const err = await main([], f.options).then(() => assert.fail('must fail'), e => e);
      assert.match(err.message, expectedPattern);
      assert.doesNotMatch(err.message, /TypeError/);
      assert.ok(older);
    });
  }

  // 5. migrateLegacyInstallation guards non-array catalog.plugins at :2046 without throwing TypeError.
  await t.test('migrateLegacyInstallation guards non-array catalog.plugins', async sub => {
    const f = fixture(sub);
    legacyStage(f.homeDir);
    write(f.catalog, '{"name":"personal","plugins":"not-an-array"}\n');
    write(f.config, `[plugins."${oldPlugin}@personal"]\nenabled = true\n`);
    let pendingCalled = false;
    migrateLegacyInstallation({
      ...f.options,
      claude: false,
      codex: true,
      onPending: () => { pendingCalled = true; },
    });
    assert.equal(pendingCalled, true, 'non-array catalog.plugins must mark pending without crashing with TypeError');
    assert.match(read(f.config), /enabled = true/, 'unverified legacy Codex registration must be preserved');
  });
});
