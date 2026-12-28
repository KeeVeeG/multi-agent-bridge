import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { main, prepareInstallation, installApplications, writeJsonAtomic, PLUGIN_NAME, RUNTIME_FILES, CLAUDE_SEND_PERMISSION, grantClaudeSendPermission } from '../scripts/install.mjs';
import { checkManifests } from '../scripts/manifests.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, 'work');
const windowsOnly = { skip: process.platform !== 'win32' && 'Windows sharing retries are platform-specific.' };

function fixture(t) {
  fs.mkdirSync(work, { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(work, 'installer-concurrency-'));
  t.after(() => {
    const resolved = fs.realpathSync(homeDir);
    const relative = path.relative(fs.realpathSync(work), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('installer-concurrency-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const marketplacePath = path.join(homeDir, '.agents', 'plugins', 'marketplace.json');
  fs.mkdirSync(path.dirname(marketplacePath), { recursive: true });
  return { homeDir, marketplacePath };
}

const previousFile = file => path.join(path.dirname(file), '.multi-agent-bridge-backups', path.basename(file) + '.previous');

function installationOptions(homeDir) {
  return { homeDir, env: {}, log() {}, execute() { return '[]'; } };
}

function backupFixture(t) {
  const setup = fixture(t);
  const prepared = prepareInstallation({ sourceRoot: root, homeDir: setup.homeDir, env: {} });
  const pluginsDir = path.dirname(prepared.destination);
  const suffixes = [1, 2].map(value => `${String(value).padStart(17, '0')}-${randomUUID()}`);
  const stagedBackups = suffixes.map(suffix => path.join(pluginsDir, `.${PLUGIN_NAME}.backup-${suffix}`));
  const marketplaceBackups = suffixes.map(suffix => `${setup.marketplacePath}.backup-${suffix}`);
  for (const directory of stagedBackups) {
    for (const relative of [...RUNTIME_FILES, '.bridge-installed', '.claude-plugin/marketplace.json']) {
      const target = path.join(directory, relative); fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(prepared.destination, relative), target);
    }
  }
  for (const filename of marketplaceBackups) fs.writeFileSync(filename, 'previous catalog');
  return { ...setup, destination: prepared.destination, pluginsDir, stagedBackups, marketplaceBackups };
}

function stagedServer(destination, manifestDirectory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(destination, manifestDirectory, 'plugin.json'), 'utf8'));
  if (typeof manifest.mcpServers === 'string') {
    const config = JSON.parse(fs.readFileSync(path.resolve(destination, manifest.mcpServers), 'utf8'));
    return config.mcpServers[PLUGIN_NAME];
  }
  return manifest.mcpServers[PLUGIN_NAME];
}

async function probeMcpStartup(server, cwd, env) {
  const child = spawn(server.command, server.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return await new Promise((resolve, reject) => {
    let buffer = '';
    let initialize;
    let tools;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error(`Staged MCP startup timed out`)), 10_000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) { child.kill(); reject(error); }
      else resolve({ initialize, tools });
    }
    function send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.once('spawn', () => send({ id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'staged-plugin-startup-test', version: '1.0.0' },
    } }));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { finish(new Error('Staged MCP stdout was not protocol JSON.')); return; }
        if (message.error) { finish(new Error(`Staged MCP protocol error: ${JSON.stringify(message.error)}`)); return; }
        if (message.id === 1) {
          initialize = message.result;
          send({ method: 'notifications/initialized', params: {} });
          send({ id: 2, method: 'tools/list', params: {} });
        } else if (message.id === 2) {
          tools = message.result?.tools;
          child.stdin.end();
        }
      }
    });
    child.once('close', code => {
      if (code !== 0) finish(new Error(`Staged MCP exited with ${code}`));
      else if (!initialize || !Array.isArray(tools)) finish(new Error(`Staged MCP exited without completing initialization and tools/list`));
      else finish();
    });
  });
}

test('successful installation prunes only marked stage backups and keeps one private settings backup', async t => {
  const setup = backupFixture(t);
  const { homeDir, marketplacePath, stagedBackups, marketplaceBackups } = setup;
  fs.writeFileSync(marketplacePath, JSON.stringify({ name: 'personal', plugins: [] }));
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, '{"model":"keep"}\n');
  const settingsBackups = marketplaceBackups.map(filename => `${settingsFile}.backup-${filename.split('.backup-')[1]}`);
  for (const filename of settingsBackups) fs.writeFileSync(filename, 'previous settings');
  const options = installationOptions(homeDir);
  options.execute = () => {
    for (const filename of [...stagedBackups, ...marketplaceBackups]) assert.ok(fs.existsSync(filename), 'backups must survive every installation command');
    return '[]';
  };
  const prepared = await main([], options);
  assert.ok(prepared.backupDirectory);
  assert.ok(prepared.marketplaceBackup);
  assert.ok(fs.existsSync(path.join(prepared.backupDirectory, '.codex-plugin', 'plugin.json')));
  assert.equal(fs.readFileSync(prepared.marketplaceBackup, 'utf8'), JSON.stringify({ name: 'personal', plugins: [] }));
  for (const filename of stagedBackups) assert.equal(fs.existsSync(filename), false);
  for (const filename of marketplaceBackups) assert.equal(fs.readFileSync(filename, 'utf8'), 'previous catalog', 'A name is not ownership.');
  for (const filename of settingsBackups) assert.equal(fs.readFileSync(filename, 'utf8'), 'previous settings');
  assert.equal(fs.readFileSync(previousFile(settingsFile), 'utf8'), '{"model":"keep"}\n');
});

test('successful installation keeps the newest existing backups when this run makes none', async t => {
  for (const target of ['--codex', '--claude']) {
    await t.test(target, async sub => {
      const { homeDir, destination, stagedBackups, marketplaceBackups } = backupFixture(sub);
      fs.rmSync(destination, { recursive: true });
      const prepared = await main([target], installationOptions(homeDir));
      assert.equal(prepared.backupDirectory, null);
      assert.equal(prepared.marketplaceBackup, null);
      assert.equal(fs.existsSync(stagedBackups[0]), false); assert.equal(fs.existsSync(stagedBackups[1]), true);
      for (const backup of marketplaceBackups) assert.equal(fs.existsSync(backup), true);
    });
  }
});

test('failed installations do not prune any older backups', async t => {
  for (const failure of ['staging', 'codex', 'claude', 'permissions']) {
    await t.test(failure, async sub => {
      const { homeDir, destination, stagedBackups, marketplaceBackups } = backupFixture(sub);
      const options = installationOptions(homeDir);
      let expected = failure === 'codex' ? /codex --version failed/ : /claude plugin install failed/;
      if (failure === 'staging') {
        fs.writeFileSync(path.join(destination, '.codex-plugin', 'plugin.json'), '{"name":"another-plugin"}');
        expected = /belongs to another/;
      } else if (failure === 'permissions') {
        const settingsFile = path.join(homeDir, '.claude', 'settings.json');
        fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
        fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: [CLAUDE_SEND_PERMISSION] } }));
        expected = /already matches/;
      } else {
        options.execute = (command, args) => {
          if (command === failure && (command === 'codex' || args[1] === 'install')) throw new Error('simulated installation failure');
          return '[]';
        };
      }
      await assert.rejects(main([], options), expected);
      for (const filename of marketplaceBackups) assert.equal(fs.readFileSync(filename, 'utf8'), 'previous catalog');
      for (const directory of stagedBackups) assert.ok(fs.existsSync(path.join(directory, '.bridge-installed')));
    });
  }
});

test('successful preparation bounds owned stage backups without removing unknown files', async t => {
  const { homeDir, stagedBackups, marketplaceBackups } = backupFixture(t);
  const options = installationOptions(homeDir);
  options.execute = () => assert.fail('Preparation must not invoke application commands');
  const prepared = await main(['--prepare-only'], options);
  assert.ok(fs.existsSync(prepared.backupDirectory));
  for (const file of stagedBackups) assert.equal(fs.existsSync(file), false);
  for (const file of marketplaceBackups) assert.ok(fs.existsSync(file));
});

test('backup pruning leaves similarly named entries and links untouched without following nested links', async t => {
  const { homeDir, pluginsDir, stagedBackups, marketplaceBackups, marketplacePath } = backupFixture(t);
  const suffix = `00000000000000003-${randomUUID()}`;
  const unrelated = [
    path.join(pluginsDir, `.${PLUGIN_NAME}.backup-not-an-installer-backup`),
    `${stagedBackups[0]}.tmp`,
    `${marketplaceBackups[0]}.tmp`,
    `${marketplacePath}.backup-${suffix}-extra`,
    path.join(pluginsDir, `.${PLUGIN_NAME}.backup-${suffix}`),
  ];
  for (const filename of unrelated) fs.writeFileSync(filename, 'unrelated');
  const unrelatedDirectory = `${marketplacePath}.backup-${suffix}`;
  fs.mkdirSync(unrelatedDirectory);
  fs.writeFileSync(path.join(unrelatedDirectory, 'keep.txt'), 'unrelated directory');
  const target = path.join(homeDir, 'unrelated-target');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'do not follow links');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const link = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-00000000000000004-${randomUUID()}`);
  fs.symlinkSync(target, link, linkType);
  fs.symlinkSync(target, path.join(stagedBackups[0], 'nested-link'), linkType);
  await main(['--codex'], installationOptions(homeDir));
  for (const filename of unrelated) assert.equal(fs.readFileSync(filename, 'utf8'), 'unrelated');
  assert.equal(fs.readFileSync(path.join(unrelatedDirectory, 'keep.txt'), 'utf8'), 'unrelated directory');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'do not follow links');
  assert.equal(fs.existsSync(stagedBackups[0]), true, 'A stage with an extra link is no longer a closed installer tree.');
});

test('installer refuses a linked marketplace parent without traversing backups', async t => {
  const { homeDir, marketplaceBackups } = backupFixture(t);
  const agents = path.join(homeDir, '.agents');
  const target = path.join(homeDir, 'linked-agents');
  fs.renameSync(agents, target);
  fs.symlinkSync(target, agents, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(main(['--codex'], installationOptions(homeDir)), /Refusing to replace a symbolic link/);
  for (const filename of marketplaceBackups) assert.equal(fs.readFileSync(filename, 'utf8'), 'previous catalog');
});

test('installer merges a marketplace entry added while runtime files are staging', t => {
  const { homeDir, marketplacePath } = fixture(t);
  const original = { name: 'keep-this-marketplace', interface: { displayName: 'Keep this name' }, plugins: [] };
  fs.writeFileSync(marketplacePath, JSON.stringify(original));
  const added = { name: 'concurrent-plugin', source: { source: 'local', path: './plugins/concurrent-plugin' }, category: 'Custom' };
  const copy = fs.copyFileSync;
  let injected = false;
  fs.copyFileSync = (...args) => {
    const result = copy(...args);
    if (!injected) {
      injected = true;
      fs.writeFileSync(marketplacePath, JSON.stringify({ ...original, plugins: [added] }));
    }
    return result;
  };
  try {
    prepareInstallation({ sourceRoot: root, homeDir, codex: true, claude: false });
  } finally {
    fs.copyFileSync = copy;
  }
  const saved = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'));
  assert.ok(injected);
  assert.equal(saved.name, original.name);
  assert.deepEqual(saved.interface, original.interface);
  assert.deepEqual(saved.plugins[0], added);
  assert.equal(saved.plugins[1].name, PLUGIN_NAME);
});

test('atomic JSON writer preserves an external catalog change made before replacement', t => {
  const { marketplacePath } = fixture(t);
  const previous = '{"name":"before","plugins":[]}\n';
  const newer = '{"name":"external-writer","plugins":[]}\n';
  fs.writeFileSync(marketplacePath, previous);
  const write = fs.writeFileSync;
  let injected = false;
  fs.writeFileSync = (filename, ...args) => {
    const result = write(filename, ...args);
    if (!injected && path.basename(String(filename)).startsWith('marketplace.json.tmp-')) {
      injected = true;
      write(marketplacePath, newer);
    }
    return result;
  };
  try {
    assert.throws(() => writeJsonAtomic(marketplacePath, { name: 'installer', plugins: [] }, { expectedPrevious: previous }), /changed before replacement/);
  } finally {
    fs.writeFileSync = write;
  }
  assert.ok(injected);
  assert.equal(fs.readFileSync(marketplacePath, 'utf8'), newer);
  assert.ok(!fs.readdirSync(path.dirname(marketplacePath)).some(name => name.includes('.tmp-')));
});

test('atomic JSON writer refuses a snapshot that was already replaced', t => {
  const { marketplacePath } = fixture(t);
  const latest = '{"name":"latest","plugins":[]}\n';
  fs.writeFileSync(marketplacePath, latest);
  assert.throws(() => writeJsonAtomic(marketplacePath, { name: 'installer' }, { expectedPrevious: null }), /changed during installation/);
  assert.equal(fs.readFileSync(marketplacePath, 'utf8'), latest);
});

test('both staged plugins share a profile state path despite different MSIX LOCALAPPDATA values', t => {
  const { homeDir } = fixture(t);
  const sourceFile = path.join(root, '.claude-plugin/plugin.json');
  const sourceBefore = fs.readFileSync(sourceFile, 'utf8');
  const expected = path.join(homeDir, '.local', 'share', 'multi-agent-bridge');
  const statePaths = [];
  for (const application of ['Codex', 'Claude']) {
    const localAppData = path.join(homeDir, 'Packages', application, 'LocalCache', 'Local');
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: { LOCALAPPDATA: localAppData } });
    assert.equal(prepared.stateDir, expected);
    assert.ok(path.isAbsolute(prepared.stateDir));
    assert.ok(!prepared.stateDir.startsWith(localAppData));
    for (const manifestDirectory of ['.codex-plugin', '.claude-plugin']) {
      statePaths.push(stagedServer(prepared.destination, manifestDirectory).env.MULTI_AGENT_BRIDGE_STATE_DIR);
    }
    const canonicalMcp = JSON.parse(fs.readFileSync(path.join(prepared.destination, 'config/mcp-source.json'), 'utf8'));
    assert.equal(canonicalMcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR, expected);
    assert.equal(fs.existsSync(path.join(prepared.destination, 'plugin.json')), false, 'native install must retain Codex env_vars forwarding');
    assert.equal(fs.existsSync(path.join(prepared.destination, 'mcp.json')), false);
    const aligned = checkManifests(prepared.destination, { allowConfiguredSource: true });
    assert.equal(aligned.packageJson.version, `${JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version}+codex.${prepared.build}`);
  }
  assert.deepEqual(statePaths, [expected, expected, expected, expected]);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), sourceBefore);
});

test('every install gives the Claude server a new configuration, so /reload-plugins restarts it on the new code', t => {
  const { homeDir } = fixture(t);
  const versions = [];
  for (let install = 0; install < 2; install++) {
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true,
      env: { LOCALAPPDATA: path.join(homeDir, 'app-private') } });
    const { version } = JSON.parse(fs.readFileSync(path.join(prepared.destination, 'package.json'), 'utf8'));
    assert.deepEqual(stagedServer(prepared.destination, '.claude-plugin').args,
      ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs', `--plugin-version=${version}`]);
    versions.push(version);
  }
  assert.notEqual(versions[0], versions[1]);
});

test('installer pins an explicit shared state override without changing portable source config', t => {
  const { homeDir } = fixture(t);
  const sourceFile = path.join(root, '.claude-plugin/plugin.json');
  const sourceBefore = fs.readFileSync(sourceFile, 'utf8');
  const override = path.join(homeDir, 'chosen-shared-state');
  const prepared = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: override, LOCALAPPDATA: path.join(homeDir, 'app-private') } });
  const config = JSON.parse(fs.readFileSync(path.join(prepared.destination, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(prepared.stateDir, override);
  assert.equal(config.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR, override);
  assert.equal(stagedServer(prepared.destination, '.codex-plugin').env.MULTI_AGENT_BRIDGE_STATE_DIR, override);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), sourceBefore);
});

test('staged Claude and Codex configurations start the complete MCP catalog from Unicode paths and an unrelated working directory', async t => {
  const { homeDir } = fixture(t);
  const sourceCodexPath = path.join(root, '.codex-plugin', 'plugin.json');
  const sourceClaudeConfigPath = path.join(root, '.claude-plugin/plugin.json');
  const originalCodex = fs.readFileSync(sourceCodexPath, 'utf8');
  const originalClaude = fs.readFileSync(sourceClaudeConfigPath, 'utf8');
  const prepared = prepareInstallation({ sourceRoot: root, homeDir });
  const copiedRoot = path.join(homeDir, 'installed copy with spaces', 'Claude Codex plugin café');
  // Node 22 on Windows may omit dot-prefixed plugin directories in a recursive
  // copy. Copy the staged runtime allowlist explicitly for this launch probe.
  for (const relative of RUNTIME_FILES) {
    const destination = path.join(copiedRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(prepared.destination, relative), destination);
  }
  const unrelatedCwd = path.join(homeDir, 'unrelated project directory');
  fs.mkdirSync(unrelatedCwd);
  const codexManifest = JSON.parse(fs.readFileSync(path.join(copiedRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(typeof codexManifest.mcpServers, 'object', 'Codex needs inline config because its legacy file loader does not expand the Claude macro');
  const codex = stagedServer(copiedRoot, '.codex-plugin');
  const claude = stagedServer(copiedRoot, '.claude-plugin');
  assert.equal(codex.cwd, './');
  assert.ok(codex.args.every(value => !value.includes('${CLAUDE_PLUGIN_ROOT}')));
  assert.ok(claude.args.some(value => value.includes('${CLAUDE_PLUGIN_ROOT}')));
  const expectedTools = ['bridge_doctor', 'bridge_panel', 'list_conversations', 'list_deliveries', 'panel_history', 'panel_retry_notice', 'panel_send', 'send'];
  for (const [application, config] of [['Codex', codex], ['Claude', claude]]) {
    assert.equal(config.env.MULTI_AGENT_BRIDGE_STATE_DIR, prepared.stateDir);
    const env = { ...process.env, ...config.env, HOME: homeDir, USERPROFILE: homeDir, LOCALAPPDATA: path.join(homeDir, `${application} app cache`) };
    for (const key of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_APP_TOOLS_PIPE_PATH',
      'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) delete env[key];
    const expandClaude = value => value.replaceAll('${CLAUDE_PLUGIN_ROOT}', copiedRoot);
    const launch = application === 'Codex'
      ? { command: config.command, args: config.args }
      : { command: expandClaude(config.command), args: config.args.map(expandClaude) };
    // Codex anchors the inline relative cwd to its installed plugin root.
    // Claude expands its root macro and can retain the unrelated project cwd.
    const launchCwd = application === 'Codex' ? path.resolve(copiedRoot, config.cwd) : unrelatedCwd;
    assert.notEqual(copiedRoot, unrelatedCwd);
    const result = await probeMcpStartup(launch, launchCwd, env);
    assert.equal(result.initialize.serverInfo.version, codexManifest.version);
    assert.deepEqual(result.initialize.capabilities.tools, {});
    assert.deepEqual(result.tools.map(tool => tool.name).sort(), [...expectedTools].sort(), `${application} startup must expose the complete catalog without a tool call`);
  }
  assert.equal(fs.readFileSync(sourceCodexPath, 'utf8'), originalCodex);
  assert.equal(fs.readFileSync(sourceClaudeConfigPath, 'utf8'), originalClaude);
  assert.equal(fs.existsSync(path.join(prepared.stateDir, 'codex-host.json')), false, 'startup tests must not publish a live app endpoint');
});

test('staging retries transient Windows sharing errors without losing the prepared plugin', windowsOnly, t => {
  const { homeDir } = fixture(t);
  const rename = fs.renameSync;
  let transientFailures = 0;
  fs.renameSync = (source, destination) => {
    if (String(source).includes(`.${PLUGIN_NAME}.stage-`) && transientFailures < 2) {
      transientFailures++;
      const error = new Error('simulated scanner sharing violation');
      error.code = 'EPERM';
      throw error;
    }
    return rename(source, destination);
  };
  let prepared;
  try {
    prepared = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true });
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(transientFailures, 2);
  assert.equal(fs.existsSync(path.join(prepared.destination, '.codex-plugin', 'plugin.json')), true);
  assert.equal(fs.readdirSync(path.join(homeDir, 'plugins')).filter(name => name.includes('.stage-')).length, 0);
});

test('staging rollback survives a transient replacement move failure', windowsOnly, t => {
  const { homeDir } = fixture(t);
  const first = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true });
  const rename = fs.renameSync;
  let transientFailures = 0;
  fs.renameSync = (source, destination) => {
    if (String(source).includes(`.${PLUGIN_NAME}.stage-`) && transientFailures < 1) {
      transientFailures++;
      const error = new Error('simulated scanner sharing violation');
      error.code = 'EBUSY';
      throw error;
    }
    return rename(source, destination);
  };
  let second;
  try {
    second = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true });
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(transientFailures, 1);
  assert.equal(second.backupDirectory.startsWith(path.join(homeDir, 'plugins')), true);
  assert.equal(fs.existsSync(path.join(second.destination, '.codex-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(first.destination), true);
});

test('a native deployment can prepare a new installation without depending on the source repository', t => {
  const { homeDir } = fixture(t);
  const first = prepareInstallation({ sourceRoot: root, homeDir: path.join(homeDir, 'first-profile'), env: {} });
  const second = prepareInstallation({ sourceRoot: first.destination, homeDir: path.join(homeDir, 'second-profile'), env: {} });
  const bundle = checkManifests(second.destination, { allowConfiguredSource: true });
  assert.equal(bundle.native, true);
  assert.equal(bundle.manifest.version, `${JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version}+codex.${second.build}`);
  assert.equal(bundle.packageJson.version, bundle.manifest.version);
  assert.equal(bundle.mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR, second.stateDir);
  assert.equal(stagedServer(second.destination, '.codex-plugin').env.MULTI_AGENT_BRIDGE_STATE_DIR, second.stateDir);
  assert.equal(stagedServer(second.destination, '.claude-plugin').env.MULTI_AGENT_BRIDGE_STATE_DIR, second.stateDir);
  assert.ok(stagedServer(second.destination, '.codex-plugin').env_vars.includes('CODEX_APP_TOOLS_PIPE_PATH'));
});

test('explicit Claude permission grant creates only the exact send allow rule', t => {
  const { homeDir } = fixture(t);
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  assert.equal(CLAUDE_SEND_PERMISSION, 'mcp__plugin_multi-agent-bridge_multi-agent-bridge__send');
  grantClaudeSendPermission({ homeDir, env: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), {
    permissions: { allow: [CLAUDE_SEND_PERMISSION] },
  });
  assert.ok(!fs.readdirSync(path.dirname(settingsFile)).some(name => name.startsWith('settings.json.backup-')));
});

test('Claude permission grant preserves settings, backs up exact previous bytes, and is idempotent', t => {
  const { homeDir } = fixture(t);
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  const existing = {
    model: 'existing-model', env: { KEEP_THIS: 'unchanged' },
    enabledPlugins: { 'existing@marketplace': true },
    permissions: {
      allow: ['Read', `${CLAUDE_SEND_PERMISSION}_other_tool`],
      deny: ['Bash(rm *)'], ask: ['Write'], defaultMode: 'auto',
      additionalDirectories: ['C:/existing/project'],
    },
  };
  const original = `${JSON.stringify(existing, null, 4)}\r\n`;
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, original);
  grantClaudeSendPermission({ homeDir, env: {} });
  const written = fs.readFileSync(settingsFile, 'utf8');
  assert.deepEqual(JSON.parse(written), {
    ...existing, permissions: { ...existing.permissions, allow: [...existing.permissions.allow, CLAUDE_SEND_PERMISSION] },
  });
  assert.equal(fs.readFileSync(previousFile(settingsFile), 'utf8'), original);
  const beforeRepeat = fs.statSync(settingsFile).mtimeMs;
  grantClaudeSendPermission({ homeDir, env: {} });
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), written);
  assert.equal(fs.statSync(settingsFile).mtimeMs, beforeRepeat);
  assert.deepEqual(fs.readdirSync(path.dirname(previousFile(settingsFile))).sort(), ['.bridge-installed', 'settings.json.previous']);
});

test('Claude permission grant respects a custom config directory and leaves the default profile untouched', t => {
  const { homeDir } = fixture(t);
  const defaultFile = path.join(homeDir, '.claude', 'settings.json');
  const customDir = path.join(homeDir, 'custom Claude config', 'profile café');
  fs.mkdirSync(path.dirname(defaultFile), { recursive: true });
  fs.writeFileSync(defaultFile, '{"model":"default-profile"}\n');
  grantClaudeSendPermission({ homeDir, env: { CLAUDE_CONFIG_DIR: customDir } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(customDir, 'settings.json'), 'utf8')), {
    permissions: { allow: [CLAUDE_SEND_PERMISSION] },
  });
  assert.equal(fs.readFileSync(defaultFile, 'utf8'), '{"model":"default-profile"}\n');
});

test('Claude permission grant refuses exact deny or ask conflicts without removing user rules', async t => {
  for (const conflictKind of ['deny', 'ask']) {
    await t.test(conflictKind, sub => {
      const { homeDir } = fixture(sub);
      const settingsFile = path.join(homeDir, '.claude', 'settings.json');
      const original = JSON.stringify({ permissions: { allow: ['Read'], [conflictKind]: [CLAUDE_SEND_PERMISSION] }, keep: 'unchanged' });
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, original);
      assert.throws(() => grantClaudeSendPermission({ homeDir, env: {} }), /deny|ask|conflict/i);
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
      assert.ok(!fs.readdirSync(path.dirname(settingsFile)).some(name => name.startsWith('settings.json.backup-') || name.includes('.tmp-')));
    });
  }
});

test('Claude permission grant respects wildcard and whole-server deny or ask rules', async t => {
  for (const [name, field, rule] of [
    ['wildcard deny', 'deny', 'mcp__*__send'],
    ['legacy wildcard deny', 'deny', 'mcp__*__send_to_codex'],
    ['wildcard ask', 'ask', `${CLAUDE_SEND_PERMISSION.slice(0, CLAUDE_SEND_PERMISSION.lastIndexOf('__'))}__*`],
    ['whole server deny', 'deny', CLAUDE_SEND_PERMISSION.slice(0, CLAUDE_SEND_PERMISSION.lastIndexOf('__'))],
  ]) {
    await t.test(name, sub => {
      const { homeDir } = fixture(sub);
      const settingsFile = path.join(homeDir, '.claude', 'settings.json');
      const original = JSON.stringify({ permissions: { allow: ['Read'], [field]: [rule] } });
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, original);
      assert.throws(() => grantClaudeSendPermission({ homeDir, env: {} }), /already matches|conflict/i);
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
    });
  }
});

test('Claude permission grant does not overwrite malformed settings or incompatible permission shapes', async t => {
  for (const [name, original] of [
    ['invalid JSON', '{not valid JSON'],
    ['settings array', '[]'],
    ['permissions string', '{"permissions":"do not replace me"}'],
    ['allow object', '{"permissions":{"allow":{"unexpected":true}}}'],
  ]) {
    await t.test(name, sub => {
      const { homeDir } = fixture(sub);
      const settingsFile = path.join(homeDir, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, original);
      assert.throws(() => grantClaudeSendPermission({ homeDir, env: {} }));
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
    });
  }
});

test('Claude permission grant preserves a concurrent settings edit instead of replacing it', t => {
  const { homeDir } = fixture(t);
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  const original = '{"permissions":{"allow":["Read"]},"model":"before"}\n';
  const newer = '{"permissions":{"allow":["Read"],"deny":["Bash"]},"model":"concurrent"}\n';
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, original);
  const write = fs.writeFileSync;
  let injected = false;
  fs.writeFileSync = (filename, ...args) => {
    const result = write(filename, ...args);
    if (!injected && path.basename(String(filename)).startsWith('settings.json.tmp-')) {
      injected = true;
      write(settingsFile, newer);
    }
    return result;
  };
  try {
    assert.throws(() => grantClaudeSendPermission({ homeDir, env: {} }), /changed|conflict/i);
  } finally {
    fs.writeFileSync = write;
  }
  assert.ok(injected, 'the collision must occur while permission settings are being staged');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), newer);
  assert.ok(!fs.readdirSync(path.dirname(settingsFile)).some(name => name.includes('.tmp-')));
});

test('normal all-app and Claude-only installations grant exactly send and preserve existing settings', async t => {
  for (const codex of [true, false]) {
    await t.test(codex ? 'all applications' : 'Claude only', sub => {
      const { homeDir } = fixture(sub);
      const settingsFile = path.join(homeDir, '.claude', 'settings.json');
      const existing = { permissions: { allow: ['Read'], ask: ['Write'], deny: ['Bash(rm *)'], defaultMode: 'auto' }, model: 'keep', enabledPlugins: { 'another@market': true } };
      const original = `${JSON.stringify(existing)}\n`;
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, original);
      const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex, claude: true });
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), original, 'staging alone must not grant permissions');
      const applicationCalls = [];
      installApplications(prepared, {
        homeDir, env: {}, log() {},
        execute(command, args) {
          applicationCalls.push([command, args]);
          assert.equal(fs.readFileSync(settingsFile, 'utf8'), original, 'permission grant occurs only after successful application installation');
          return JSON.stringify([]);
        },
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), {
        ...existing, permissions: { ...existing.permissions, allow: ['Read', CLAUDE_SEND_PERMISSION] },
      });
      assert.equal(applicationCalls.some(([command]) => command === 'codex'), codex);
      assert.ok(applicationCalls.some(([command, args]) => command === 'claude' && args[0] === 'plugin' && args[1] === 'install'));
      assert.equal(fs.readFileSync(previousFile(settingsFile), 'utf8'), original);
    });
  }
});

test('Codex-only installation and preparation-only staging do not grant Claude permissions', t => {
  const { homeDir } = fixture(t);
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  for (const existing of [false, true]) {
    const original = '{"permissions":{"allow":["Read"],"ask":["Write"]},"model":"keep"}\n';
    if (existing) {
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, original);
    }
    prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: true, claude: true });
    const codexOnly = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: true, claude: false });
    installApplications(codexOnly, {
      homeDir, env: {}, log() {},
      execute(command) { assert.equal(command, 'codex'); return JSON.stringify({}); },
      grantPermission() { assert.fail('Codex-only installation must not grant a Claude permission'); },
    });
    if (existing) assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
    else assert.equal(fs.existsSync(settingsFile), false);
  }
  assert.ok(!fs.readdirSync(path.dirname(settingsFile)).some(name => name.startsWith('settings.json.backup-')));
});

test('failed Claude plugin installation does not grant send permission', t => {
  const { homeDir } = fixture(t);
  const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true });
  assert.throws(() => installApplications(prepared, {
    homeDir, env: {}, log() {},
    execute(command, args) {
      assert.equal(command, 'claude');
      if (args[0] === 'plugin' && args[1] === 'install') throw new Error('Simulated Claude installation failure');
      return JSON.stringify([]);
    },
    grantPermission() { assert.fail('A failed installation must not grant permission'); },
  }), /Simulated Claude installation failure/);
  assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'settings.json')), false);
});

test('primary staging finally and undoStage retry transient sharing errors when removing temporary stage', async t => {
  const retryOption = process.platform === 'win32' ? undefined : { enabled: true, fileTimeoutMs: 500 };

  // 1. prepareInstallation finally retries transient EBUSY/EPERM on temporary cleanup without masking the original error.
  {
    const { homeDir } = fixture(t);
    const pluginsDir = path.join(homeDir, 'plugins');
    const rename = fs.renameSync;
    const remove = fs.rmSync;
    let finallyRmFailures = 0;
    const seenOpts = [];
    fs.renameSync = (source, destination) => {
      if (path.basename(String(source)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        throw Object.assign(new Error('simulated primary stage publish failure'), { code: 'EXDEV' });
      }
      return rename(source, destination);
    };
    fs.rmSync = (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        seenOpts.push(opts);
        if (finallyRmFailures < 2) {
          finallyRmFailures++;
          throw Object.assign(new Error('transient lock on primary temporary stage'), { code: finallyRmFailures === 1 ? 'EBUSY' : 'EPERM' });
        }
      }
      return remove(target, opts);
    };
    try {
      assert.throws(
        () => prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true, env: {}, liveUpgrade: retryOption }),
        /simulated primary stage publish failure/,
      );
    } finally {
      fs.renameSync = rename;
      fs.rmSync = remove;
    }
    assert.equal(finallyRmFailures, 2);
    assert.equal(seenOpts.length, 3);
    assert.ok(seenOpts.every(opts => opts?.recursive === true && opts?.force === true));
    assert.deepEqual(fs.readdirSync(pluginsDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }

  // 2. Primary undoStage retries transient EPERM/EACCES during per-file deletion and root rmdirSync, surviving partial deletion cleanly.
  {
    const { homeDir } = fixture(t);
    const pluginsDir = path.join(homeDir, 'plugins');
    const first = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true, env: {} });
    const originalPackageJson = fs.readFileSync(path.join(first.destination, 'package.json'), 'utf8');
    const unlink = fs.unlinkSync;
    const rmdir = fs.rmdirSync;
    let inRollback = false;
    let unlinkedEarlierInStage = 0;
    let sawPartialDeletionBeforeRetry = false;
    let undoUnlinkFailures = 0;
    let undoRmdirFailures = 0;
    fs.unlinkSync = target => {
      const targetStr = String(target);
      if (inRollback && targetStr.includes(`.${PLUGIN_NAME}.stage-`)) {
        if (targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && undoUnlinkFailures < 2) {
          if (unlinkedEarlierInStage > 0) sawPartialDeletionBeforeRetry = true;
          undoUnlinkFailures++;
          throw Object.assign(new Error('transient lock on primary undoStage file'), { code: undoUnlinkFailures === 1 ? 'EPERM' : 'EACCES' });
        }
        const result = unlink(target);
        unlinkedEarlierInStage++;
        return result;
      }
      return unlink(target);
    };
    fs.rmdirSync = (target, opts) => {
      if (inRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && undoRmdirFailures < 1) {
        undoRmdirFailures++;
        throw Object.assign(new Error('transient lock on primary undoStage root dir'), { code: 'EBUSY' });
      }
      return rmdir(target, opts);
    };
    try {
      await assert.rejects(
        main(['--claude'], {
          ...installationOptions(homeDir),
          liveUpgrade: retryOption,
          execute(app, args) {
            if (app === 'claude' && args[1] === 'install') {
              inRollback = true;
              throw new Error('simulated claude install refusal for primary undoStage retry');
            }
            return '[]';
          },
        }),
        error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
      );
    } finally {
      fs.unlinkSync = unlink;
      fs.rmdirSync = rmdir;
    }
    assert.equal(sawPartialDeletionBeforeRetry, true, 'earlier files must have been unlinked before mid-tree sharing retry');
    assert.equal(undoUnlinkFailures, 2);
    assert.equal(undoRmdirFailures, 1);
    assert.equal(fs.readFileSync(path.join(first.destination, 'package.json'), 'utf8'), originalPackageJson);
    assert.deepEqual(fs.readdirSync(pluginsDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }
});

test('R4 P1-1: primary removeMoved fails closed on ENOTEMPTY when a concurrent file is added mid-cleanup', async t => {
  const { homeDir } = fixture(t);
  const pluginsDir = path.join(homeDir, 'plugins');
  const first = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true, env: {} });
  const unlink = fs.unlinkSync;
  let inRollback = false;
  let injectedFile = null;
  fs.unlinkSync = target => {
    const resolved = path.resolve(String(target));
    if (inRollback && !injectedFile && resolved.includes(`.${PLUGIN_NAME}.stage-`)) {
      const stageDir = resolved.slice(0, resolved.indexOf(`.${PLUGIN_NAME}.stage-`) + path.basename(resolved.slice(resolved.indexOf(`.${PLUGIN_NAME}.stage-`)).split(path.sep)[0]).length);
      injectedFile = path.join(stageDir, 'concurrent-note.txt');
      fs.writeFileSync(injectedFile, 'keep concurrent file');
    }
    return unlink(target);
  };
  try {
    await assert.rejects(
      main(['--claude'], {
        ...installationOptions(homeDir),
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') {
            inRollback = true;
            throw new Error('simulated claude install failure');
          }
          return '[]';
        },
      }),
      error => /Rollback could not finish/.test(error.message) && /ENOTEMPTY/.test(error.message),
    );
  } finally {
    fs.unlinkSync = unlink;
  }
  assert.ok(injectedFile && fs.existsSync(injectedFile), 'concurrent file added mid-cleanup must be preserved');
  assert.equal(fs.readFileSync(injectedFile, 'utf8'), 'keep concurrent file');
  assert.equal(fs.existsSync(first.destination), true);
  assert.equal(fs.readdirSync(pluginsDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)).length, 1);
});

test('R4 P2-5: claude plugin marketplace add rollback uses selectsStage known_marketplaces.json fallback', async t => {
  // 1. Positive case: marketplace list omits inline source.path, known_marketplaces.json identifies our stage -> rollback removes it cleanly.
  {
    const { homeDir } = fixture(t);
    const claudeConfigDir = path.join(homeDir, 'custom-claude-config');
    const knownPath = path.join(claudeConfigDir, 'plugins', 'known_marketplaces.json');
    let marketPresent = false;
    let removeCalls = 0;
    await assert.rejects(
      main(['--claude'], {
        homeDir,
        env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
        log() {},
        execute(app, args) {
          if (args[0] === '--version') return '1';
          if (app === 'claude' && args[1] === 'marketplace') {
            if (args[2] === 'list') return JSON.stringify(marketPresent ? [{ name: 'multi-agent-local' }] : []);
            if (args[2] === 'add') {
              marketPresent = true;
              fs.mkdirSync(path.dirname(knownPath), { recursive: true });
              fs.writeFileSync(knownPath, JSON.stringify({
                'multi-agent-local': { installLocation: args[3] },
              }));
              throw new Error('simulated marketplace add failure after writing known_marketplaces.json');
            }
            if (args[2] === 'remove') {
              removeCalls++;
              marketPresent = false;
              return '{}';
            }
          }
          return '[]';
        },
      }),
      error => /claude plugin marketplace add failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(removeCalls, 1, 'rollback must remove marketplace verified via known_marketplaces.json fallback');
    assert.equal(marketPresent, false);
  }

  // 2. Negative case: known_marketplaces.json points elsewhere -> rollback refuses with ownership uncertain and leaves it alone.
  {
    const { homeDir } = fixture(t);
    const claudeConfigDir = path.join(homeDir, 'custom-claude-config');
    const knownPath = path.join(claudeConfigDir, 'plugins', 'known_marketplaces.json');
    const foreignDir = path.join(homeDir, 'foreign-marketplace');
    fs.mkdirSync(foreignDir, { recursive: true });
    let marketPresent = false;
    let removeCalls = 0;
    await assert.rejects(
      main(['--claude'], {
        homeDir,
        env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
        log() {},
        execute(app, args) {
          if (args[0] === '--version') return '1';
          if (app === 'claude' && args[1] === 'marketplace') {
            if (args[2] === 'list') return JSON.stringify(marketPresent ? [{ name: 'multi-agent-local' }] : []);
            if (args[2] === 'add') {
              marketPresent = true;
              fs.mkdirSync(path.dirname(knownPath), { recursive: true });
              fs.writeFileSync(knownPath, JSON.stringify({
                'multi-agent-local': { installLocation: foreignDir },
              }));
              throw new Error('simulated marketplace add failure');
            }
            if (args[2] === 'remove') {
              removeCalls++;
              return '{}';
            }
          }
          return '[]';
        },
      }),
      error => /Rollback could not finish/.test(error.message) && /Marketplace ownership is uncertain/.test(error.message),
    );
    assert.equal(removeCalls, 0, 'rollback must not remove a marketplace whose known_marketplaces.json points elsewhere');
    assert.equal(marketPresent, true);
  }
});

test('R5 P2-1: primary installer pins valid MULTI_AGENT_BRIDGE_LOG (case-normalized) and fails closed preflight on invalid values', async t => {
  for (const [input, expected] of [['debug', 'debug'], ['  Info,StdErr  ', 'info,stderr']]) {
    const { homeDir } = fixture(t);
    const prepared = await main(['--claude', '--prepare-only'], {
      homeDir,
      env: { MULTI_AGENT_BRIDGE_LOG: input },
      log() {},
      execute() { assert.fail('must not run CLIs'); },
    });
    const sourceMcp = JSON.parse(fs.readFileSync(path.join(prepared.destination, 'config', 'mcp-source.json'), 'utf8'));
    assert.equal(sourceMcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, expected);
    assert.equal(stagedServer(prepared.destination, '.codex-plugin').env.MULTI_AGENT_BRIDGE_LOG, expected);
    assert.equal(stagedServer(prepared.destination, '.claude-plugin').env.MULTI_AGENT_BRIDGE_LOG, expected);
    assert.equal(
      checkManifests(prepared.destination, { allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG,
      expected,
    );
  }

  for (const invalid of ['verbose', 'debug,stdout', 'debug, stderr', '   ', 'debug\n', '${MULTI_AGENT_BRIDGE_LOG}']) {
    const { homeDir } = fixture(t);
    await assert.rejects(
      main(['--claude', '--prepare-only'], {
        homeDir,
        env: { MULTI_AGENT_BRIDGE_LOG: invalid },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
      }),
      /MULTI_AGENT_BRIDGE_LOG/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, 'plugins')), false, `invalid ${JSON.stringify(invalid)} must fail preflight before creating ~/plugins`);
  }
});

test('R5 P2-2: primary backup pruning uses removeVerifiedTree and preserves concurrent edit or added file during sharing retry', async t => {
  for (const mode of ['edit-during-retry', 'added-file-enotempty']) {
    const { homeDir, stagedBackups } = backupFixture(t);
    const olderBackup = stagedBackups[0];
    const unlink = fs.unlinkSync;
    let preservedPath = null;
    fs.unlinkSync = target => {
      const resolved = path.resolve(String(target));
      if (!preservedPath && resolved.startsWith(path.resolve(olderBackup) + path.sep)) {
        if (mode === 'edit-during-retry' && resolved === path.resolve(olderBackup, 'scripts', 'mcp.mjs')) {
          preservedPath = resolved;
          fs.writeFileSync(preservedPath, 'edited during primary backup prune retry');
          throw Object.assign(new Error('transient lock during primary backup prune'), { code: 'EBUSY' });
        }
        if (mode === 'added-file-enotempty') {
          preservedPath = path.join(olderBackup, 'user-added.txt');
          fs.writeFileSync(preservedPath, 'added during primary backup prune');
        }
      }
      return unlink(target);
    };
    let prepared;
    try {
      prepared = await main(['--claude', '--prepare-only'], {
        ...installationOptions(homeDir),
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true },
      });
    } finally {
      fs.unlinkSync = unlink;
    }

    assert.equal(prepared.cleanupPending, true, `${mode}: pruning conflict must set cleanupPending`);
    assert.ok(preservedPath && fs.existsSync(preservedPath), `${mode}: concurrent user change in pruned primary backup must be preserved`);
    assert.equal(
      fs.readFileSync(preservedPath, 'utf8'),
      mode === 'edit-during-retry' ? 'edited during primary backup prune retry' : 'added during primary backup prune',
    );
  }
});

test('R7 Item 2 & Item 8: resolveInstallEnv validates inherited SSH host, uses last-key case-insensitive env lookup, trims/validates path vars, and rejects non-.exe Codex bin on Windows', async t => {
  // 1. Inherited invalid empty MULTI_AGENT_BRIDGE_SSH_HOST from sourceConfig is rejected in resolveInstallEnv.
  {
    const { homeDir } = fixture(t);
    const customSource = path.join(homeDir, 'custom-source');
    const sourceMcp = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json'), 'utf8'));
    for (const rel of ['plugin.json', 'mcp.json', 'package.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', ...RUNTIME_FILES.filter(f => !['config/plugin-source.json', 'config/mcp-source.json'].includes(f))]) {
      const src = path.join(root, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(customSource, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    sourceMcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_SSH_HOST: '' };
    fs.writeFileSync(path.join(customSource, 'mcp.json'), JSON.stringify(sourceMcp, null, 2) + '\n');
    assert.throws(
      () => prepareInstallation({ sourceRoot: customSource, homeDir: path.join(homeDir, 'profile'), env: {}, codex: false, claude: true, log() {} }),
      /SSH host alias/,
    );

    // Valid inherited alias is preserved.
    sourceMcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_SSH_HOST: 'inherited-box' };
    fs.writeFileSync(path.join(customSource, 'mcp.json'), JSON.stringify(sourceMcp, null, 2) + '\n');
    const okPrepared = prepareInstallation({ sourceRoot: customSource, homeDir: path.join(homeDir, 'profile-ok'), env: {}, codex: false, claude: true, log() {} });
    assert.equal(stagedServer(okPrepared.destination, '.codex-plugin').env.MULTI_AGENT_BRIDGE_SSH_HOST, 'inherited-box');
  }

  // 2. Trim and validate CLAUDE_CONFIG_DIR, CODEX_HOME, MULTI_AGENT_BRIDGE_REGISTRY_DIR, and XDG_CONFIG_HOME.
  {
    const { homeDir } = fixture(t);
    const customClaude = path.join(homeDir, 'trimmed-claude');
    const customCodex = path.join(homeDir, 'trimmed-codex');
    const customRegistry = path.join(homeDir, 'trimmed-registry');
    const prepared = prepareInstallation({
      sourceRoot: root,
      homeDir,
      codex: false,
      claude: true,
      env: {
        CLAUDE_CONFIG_DIR: `  ${customClaude}  `,
        CODEX_HOME: `\t${customCodex}\t`,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: ` ${customRegistry} `,
        XDG_CONFIG_HOME: '   ',
      },
      log() {},
    });
    const pinned = stagedServer(prepared.destination, '.codex-plugin').env;
    assert.equal(pinned.CLAUDE_CONFIG_DIR, path.resolve(customClaude));
    assert.equal(pinned.CODEX_HOME, path.resolve(customCodex));
    assert.equal(pinned.MULTI_AGENT_BRIDGE_REGISTRY_DIR, path.resolve(customRegistry));

    // Whitespace-only values are ignored (not pinned).
    const { homeDir: wsHome } = fixture(t);
    const wsPrepared = prepareInstallation({
      sourceRoot: root,
      homeDir: wsHome,
      codex: false,
      claude: true,
      env: {
        CLAUDE_CONFIG_DIR: '   ',
        CODEX_HOME: '\t ',
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: '  ',
        XDG_CONFIG_HOME: '  ',
      },
      log() {},
    });
    const wsPinned = stagedServer(wsPrepared.destination, '.codex-plugin').env;
    assert.equal(Object.hasOwn(wsPinned, 'CLAUDE_CONFIG_DIR'), false);
    assert.equal(Object.hasOwn(wsPinned, 'CODEX_HOME'), false);
    assert.equal(Object.hasOwn(wsPinned, 'MULTI_AGENT_BRIDGE_REGISTRY_DIR'), false);

    // Control chars, UNC prefixes, and ${ template expansions fail closed before creating ~/plugins.
    for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MULTI_AGENT_BRIDGE_REGISTRY_DIR', 'XDG_CONFIG_HOME']) {
      for (const bad of ['\\\\attacker\\share\\dir', '//attacker/share/dir', '/tmp/${SECRET}', 'bad\npath', 'bad\rpath', 'bad\0path']) {
        const { homeDir: badHome } = fixture(t);
        await assert.rejects(
          main(['--claude', '--prepare-only'], { homeDir: badHome, env: { [key]: bad }, log() {}, execute() { assert.fail('no cli'); } }),
          new RegExp(`Invalid ${key}`),
          `${key} must reject ${JSON.stringify(bad)}`,
        );
        assert.equal(fs.existsSync(path.join(badHome, 'plugins')), false);
      }
    }
  }

  // 3. Last-key case-insensitive env reads on Windows across resolveInstallEnv and grantClaudeSendPermission.
  if (process.platform === 'win32') {
    const { homeDir } = fixture(t);
    const customClaude = path.join(homeDir, 'win-claude-lower');
    const customCodex = path.join(homeDir, 'win-codex-lower');
    const customReg = path.join(homeDir, 'win-reg-lower');
    const env = {
      MULTI_AGENT_BRIDGE_SSH_HOST: 'bad;cmd',
      multi_agent_bridge_ssh_host: 'win-alias',
      CLAUDE_CONFIG_DIR: '\\\\ignored-first\\share',
      claude_config_dir: customClaude,
      codex_home: customCodex,
      multi_agent_bridge_registry_dir: customReg,
      multi_agent_bridge_daemon: 'off',
      multi_agent_bridge_antigravity_host: 'off',
      multi_agent_bridge_opencode_url: 'http://127.0.0.1:4199',
      multi_agent_bridge_opencode_username: 'winuser',
      multi_agent_bridge_log: 'INFO',
    };
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, codex: false, claude: true, env, log() {} });
    const pinned = stagedServer(prepared.destination, '.codex-plugin').env;
    assert.equal(pinned.MULTI_AGENT_BRIDGE_SSH_HOST, 'win-alias');
    assert.equal(pinned.CLAUDE_CONFIG_DIR, path.resolve(customClaude));
    assert.equal(pinned.CODEX_HOME, path.resolve(customCodex));
    assert.equal(pinned.MULTI_AGENT_BRIDGE_REGISTRY_DIR, path.resolve(customReg));
    assert.equal(pinned.MULTI_AGENT_BRIDGE_DAEMON, 'off');
    assert.equal(pinned.MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST, 'off');
    assert.equal(pinned.MULTI_AGENT_BRIDGE_OPENCODE_URL, 'http://127.0.0.1:4199');
    assert.equal(pinned.MULTI_AGENT_BRIDGE_OPENCODE_USERNAME, 'winuser');
    assert.equal(pinned.MULTI_AGENT_BRIDGE_LOG, 'info');

    const granted = grantClaudeSendPermission({ homeDir, env });
    assert.equal(granted.settingsPath, path.join(customClaude, 'settings.json'));
    assert.equal(granted.added, true);
  }

  // 4. Reject non-.exe MULTI_AGENT_BRIDGE_CODEX_BIN on Windows in both resolveInstallEnv and run().
  if (process.platform === 'win32') {
    for (const badBin of ['C:\\bin\\codex.cmd', 'C:\\bin\\codex.bat', 'C:\\bin\\codex.js', 'C:\\bin\\codex']) {
      const { homeDir } = fixture(t);
      await assert.rejects(
        main(['--codex', '--prepare-only'], { homeDir, env: { MULTI_AGENT_BRIDGE_CODEX_BIN: badBin }, log() {}, execute() { assert.fail('no cli'); } }),
        /MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex \.exe, not a \.cmd\/\.bat shim or script\./,
        `main must reject ${badBin}`,
      );
      assert.throws(
        () => prepareInstallation({ sourceRoot: root, homeDir, codex: true, claude: false, env: { multi_agent_bridge_codex_bin: badBin }, log() {} }),
        /MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex \.exe, not a \.cmd\/\.bat shim or script\./,
      );
      // Direct run() path via installApplications without custom execute.
      const prepared = prepareInstallation({ sourceRoot: root, homeDir, codex: true, claude: false, env: {}, log() {} });
      assert.throws(
        () => installApplications(prepared, { homeDir, env: { MULTI_AGENT_BRIDGE_CODEX_BIN: badBin }, log() {} }),
        /MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex \.exe, not a \.cmd\/\.bat shim or script\./,
      );
    }
    // Native .exe (process.execPath) succeeds cleanly.
    const { homeDir } = fixture(t);
    const ok = prepareInstallation({ sourceRoot: root, homeDir, codex: true, claude: false, env: { MULTI_AGENT_BRIDGE_CODEX_BIN: process.execPath }, log() {} });
    assert.equal(stagedServer(ok.destination, '.codex-plugin').env.MULTI_AGENT_BRIDGE_CODEX_BIN, process.execPath);
  }
});

test('R7 Item 9: writeJsonAtomic retries transient sharing errors on linkSync/renameSync and re-verifies checkParent and expectedPrevious before each retry', t => {
  // 1. Transient sharing errors on linkSync (first creation) and renameSync (backup + target replacement) succeed on retry.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'atomic-retry', 'config.json');
    let linkFailures = 0;
    const origLink = fs.linkSync;
    fs.linkSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target) && linkFailures < 2) {
        linkFailures++;
        throw Object.assign(new Error('transient link EBUSY'), { code: linkFailures === 1 ? 'EBUSY' : 'EPERM' });
      }
      return origLink(src, dst);
    };
    try {
      const backup = writeJsonAtomic(target, { step: 1 }, { expectedPrevious: null, retryOptions: { enabled: true, timeoutMs: 1000 } });
      assert.equal(backup, null);
    } finally {
      fs.linkSync = origLink;
    }
    assert.equal(linkFailures, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { step: 1 });

    const beforeStep2 = fs.readFileSync(target, 'utf8');
    let backupRenameFailures = 0;
    let targetRenameFailures = 0;
    const origRename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      const resolvedDst = path.resolve(String(dst));
      if (resolvedDst.endsWith('.previous') && backupRenameFailures < 1) {
        backupRenameFailures++;
        throw Object.assign(new Error('transient backup rename EACCES'), { code: 'EACCES' });
      }
      if (resolvedDst === path.resolve(target) && targetRenameFailures < 2) {
        targetRenameFailures++;
        throw Object.assign(new Error('transient target rename EBUSY'), { code: targetRenameFailures === 1 ? 'EBUSY' : 'EPERM' });
      }
      return origRename(src, dst);
    };
    let backup;
    try {
      backup = writeJsonAtomic(target, { step: 2 }, { expectedPrevious: beforeStep2, retryOptions: { enabled: true, timeoutMs: 1000 } });
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(backupRenameFailures, 1);
    assert.equal(targetRenameFailures, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { step: 2 });
    assert.equal(fs.readFileSync(backup, 'utf8'), beforeStep2);
  }

  // 2. Concurrent modification between retry attempts is detected by re-running expectedPrevious check before retrying rename.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'atomic-race', 'config.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const initial = '{"v":1}\n';
    const external = '{"v":"external-concurrent-edit"}\n';
    fs.writeFileSync(target, initial);
    const origRename = fs.renameSync;
    let renameAttempts = 0;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        renameAttempts++;
        if (renameAttempts === 1) {
          fs.writeFileSync(target, external);
          throw Object.assign(new Error('transient lock during concurrent edit'), { code: 'EBUSY' });
        }
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: initial, label: 'test config', retryOptions: { enabled: true, timeoutMs: 1000 } }),
        /changed before replacement/,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(renameAttempts, 1, 'second rename attempt must be prevented after expectedPrevious mismatch');
    assert.equal(fs.readFileSync(target, 'utf8'), external);
  }

  // 3. checkParent is re-run on each retry attempt before renaming.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'atomic-parent', 'config.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const initial = '{"v":1}\n';
    fs.writeFileSync(target, initial);
    let parentSafe = true;
    let checkParentCalls = 0;
    let renameAttempts = 0;
    const origRename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        renameAttempts++;
        if (renameAttempts === 1) {
          parentSafe = false;
          throw Object.assign(new Error('transient lock before parent became unsafe'), { code: 'EPERM' });
        }
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, {
          expectedPrevious: initial,
          checkParent() {
            checkParentCalls++;
            if (!parentSafe) throw new Error('parent became symlink during retry');
          },
          retryOptions: { enabled: true, timeoutMs: 1000 },
        }),
        /parent became symlink during retry/,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(renameAttempts, 1, 'second rename must not execute once checkParent fails');
    assert.ok(checkParentCalls >= 4);
    assert.equal(fs.readFileSync(target, 'utf8'), initial);
  }
});

test('R7 Item 1: primary stage and backup files enforce private POSIX permissions (no group/other bits)', { skip: process.platform === 'win32' }, async t => {
  const { homeDir } = fixture(t);
  await main(['--claude', '--prepare-only'], installationOptions(homeDir));
  const second = await main(['--claude', '--prepare-only'], installationOptions(homeDir));
  const walkAndAssertPrivate = dir => {
    assert.equal(fs.statSync(dir).mode & 0o077, 0, `expected private mode on dir ${dir}`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkAndAssertPrivate(full);
      else assert.equal(fs.statSync(full).mode & 0o077, 0, `expected private mode on file ${full}`);
    }
  };
  walkAndAssertPrivate(second.destination);
  walkAndAssertPrivate(second.backupDirectory);
});

test('R8 C10 P1-1 & IU05: writeJsonAtomic preserves prior .previous backup on target publish failure, preserves temporaryBackup on post-publish backup failure, and never retries verifyBeforePublish after linkSync/renameSync publishes on disk', t => {
  // 1. Failed target publish must NOT clobber prior .previous backup and must clean up temporary/.prev files.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'atomic-order-fail', 'config.json');
    const priorBackup = previousFile(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"v":1}\n');
    const b1 = writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n', retryOptions: { enabled: false } });
    assert.equal(b1, priorBackup);
    assert.equal(fs.readFileSync(priorBackup, 'utf8'), '{"v":1}\n');
    const v2Raw = fs.readFileSync(target, 'utf8');

    const origRename = fs.renameSync;
    let publishedCallbackCalled = false;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        throw Object.assign(new Error('simulated target publish failure'), { code: 'EACCES' });
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 3 }, {
          expectedPrevious: v2Raw,
          onPublished: () => { publishedCallbackCalled = true; },
          retryOptions: { enabled: true, timeoutMs: 50 },
        }),
        /simulated target publish failure/,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(publishedCallbackCalled, false);
    assert.equal(fs.readFileSync(target, 'utf8'), v2Raw, 'target must remain untouched');
    assert.equal(fs.readFileSync(priorBackup, 'utf8'), '{"v":1}\n', 'prior .previous backup must NOT be clobbered when target publish fails');
    assert.deepEqual(
      fs.readdirSync(path.dirname(priorBackup)).sort(),
      ['.bridge-installed', 'config.json.previous'],
      'failed target publish must clean up temporary and .prev files',
    );
  }

  // 2. Post-publish backup promotion failure preserves temporaryBackup (does not unlink in finally) and keeps onPublished semantics.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'atomic-backup-promote-fail', 'config.json');
    const priorBackup = previousFile(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"v":1}\n');
    writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n', retryOptions: { enabled: false } });
    const v2Raw = fs.readFileSync(target, 'utf8');

    const origRename = fs.renameSync;
    let publishedCallbackCalled = false;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(priorBackup)) {
        throw Object.assign(new Error('simulated post-publish backup promote failure'), { code: 'EACCES' });
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 3 }, {
          expectedPrevious: v2Raw,
          onPublished: () => { publishedCallbackCalled = true; },
          retryOptions: { enabled: true, timeoutMs: 50 },
        }),
        /simulated post-publish backup promote failure/,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(publishedCallbackCalled, true, 'onPublished must have fired before post-publish backup promotion');
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 3 });
    assert.equal(fs.readFileSync(priorBackup, 'utf8'), '{"v":1}\n', 'prior .previous remains intact');
    const preservedPrev = fs.readdirSync(path.dirname(priorBackup)).filter(name => name.endsWith('.prev'));
    assert.equal(preservedPrev.length, 1, 'temporaryBackup (.prev) must be preserved when post-publish promotion fails');
    assert.equal(fs.readFileSync(path.join(path.dirname(priorBackup), preservedPrev[0]), 'utf8'), v2Raw);
  }

  // 3. Post-publish EBUSY after linkSync or renameSync succeeds on disk must NOT retry verifyBeforePublish().
  for (const mode of ['link', 'rename']) {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, `atomic-post-publish-ebusy-${mode}`, 'config.json');
    let expectedPrevious = null;
    if (mode === 'rename') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      expectedPrevious = '{"v":1}\n';
      fs.writeFileSync(target, expectedPrevious);
    }
    const hookName = mode === 'link' ? 'linkSync' : 'renameSync';
    const origFn = fs[hookName];
    let calls = 0;
    let onPublishedCalls = 0;
    fs[hookName] = (src, dst) => {
      const res = origFn(src, dst);
      if (path.resolve(String(dst)) === path.resolve(target)) {
        calls++;
        throw Object.assign(new Error(`post-publish ${mode} EBUSY`), { code: 'EBUSY' });
      }
      return res;
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, {
          expectedPrevious,
          onPublished: () => { onPublishedCalls++; },
          retryOptions: { enabled: true, timeoutMs: 1000 },
        }),
        err => err?.code === 'EBUSY' && err.message === `post-publish ${mode} EBUSY`,
      );
    } finally {
      fs[hookName] = origFn;
    }
    assert.equal(calls, 1, `${mode}: must not retry publish after inode already landed at target`);
    assert.equal(onPublishedCalls, 1, `${mode}: onPublished must be invoked once`);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 2 });
    if (mode === 'rename') {
      const backupDir = path.dirname(previousFile(target));
      const preservedPrev = fs.readdirSync(backupDir).filter(name => name.endsWith('.prev'));
      assert.equal(preservedPrev.length, 1, 'rename post-publish error must preserve temporaryBackup');
      assert.equal(fs.readFileSync(path.join(backupDir, preservedPrev[0]), 'utf8'), expectedPrevious);
    }
  }
});

test('R8 C10 P1-3: readValidatedPathEnv rejects mixed-slash UNC paths and win32 UNC resolutions, and validates MULTI_AGENT_BRIDGE_STATE_DIR before defaultStateDir', async t => {
  // 1. Mixed-slash UNC paths rejected across all path env vars and binary/service path overrides.
  for (const key of [
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MULTI_AGENT_BRIDGE_REGISTRY_DIR', 'XDG_CONFIG_HOME', 'MULTI_AGENT_BRIDGE_STATE_DIR',
    'MULTI_AGENT_BRIDGE_CODEX_BIN', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
    'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', 'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
  ]) {
    for (const bad of ['\\/attacker\\share\\dir', '/\\attacker/share/dir']) {
      const { homeDir } = fixture(t);
      await assert.rejects(
        main(['--claude', '--prepare-only'], { homeDir, env: { [key]: bad }, log() {}, execute() { assert.fail('no cli'); } }),
        new RegExp(`Invalid ${key}`),
        `${key} must reject mixed-slash UNC ${JSON.stringify(bad)}`,
      );
      assert.equal(fs.existsSync(path.join(homeDir, 'plugins')), false);
    }
  }

  // 2. MULTI_AGENT_BRIDGE_STATE_DIR is validated BEFORE defaultStateDir touches fs.lstatSync.
  for (const bad of ['\\\\attacker\\share\\state', '//attacker/share/state', '\\/attacker\\share\\state', '/\\attacker/share/state', '/tmp/${SECRET}/state', 'bad\nstate', 'bad\0state']) {
    const { homeDir } = fixture(t);
    const origLstat = fs.lstatSync;
    const lstatPaths = [];
    fs.lstatSync = (target, ...args) => {
      lstatPaths.push(String(target));
      return origLstat(target, ...args);
    };
    try {
      await assert.rejects(
        main(['--claude', '--prepare-only'], { homeDir, env: { MULTI_AGENT_BRIDGE_STATE_DIR: bad }, log() {}, execute() { assert.fail('no cli'); } }),
        /Invalid MULTI_AGENT_BRIDGE_STATE_DIR/,
        `MULTI_AGENT_BRIDGE_STATE_DIR must reject ${JSON.stringify(bad)}`,
      );
    } finally {
      fs.lstatSync = origLstat;
    }
    assert.equal(lstatPaths.some(p => p.includes('attacker') || p.includes('${SECRET}')), false, `defaultStateDir must never lstat rejected stateDir ${JSON.stringify(bad)}`);
    assert.equal(fs.existsSync(path.join(homeDir, 'plugins')), false);
  }

  // 3. Whitespace-only MULTI_AGENT_BRIDGE_STATE_DIR falls back to default state dir; padded valid path is trimmed.
  {
    const { homeDir } = fixture(t);
    const wsPrepared = prepareInstallation({
      sourceRoot: root,
      homeDir,
      codex: false,
      claude: true,
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: '   \t ' },
      log() {},
    });
    assert.equal(wsPrepared.stateDir, path.join(homeDir, '.local', 'share', 'multi-agent-bridge'));

    const customState = path.join(homeDir, 'trimmed-state');
    const trimmedPrepared = prepareInstallation({
      sourceRoot: root,
      homeDir,
      codex: false,
      claude: true,
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: `  ${customState}  ` },
      log() {},
    });
    assert.equal(trimmedPrepared.stateDir, path.resolve(customState));
  }

  // 4. On win32, path.resolve returning a UNC path is rejected even without leading double slashes.
  if (process.platform === 'win32') {
    const { homeDir } = fixture(t);
    const origResolve = path.resolve;
    t.mock.method(path, 'resolve', (...args) => {
      if (args.length === 1 && args[0] === 'relative-unc-escape') return '\\\\attacker\\share\\escaped';
      return origResolve(...args);
    });
    await assert.rejects(
      main(['--claude', '--prepare-only'], {
        homeDir,
        env: { MULTI_AGENT_BRIDGE_STATE_DIR: 'relative-unc-escape' },
        log() {},
        execute() { assert.fail('no cli'); },
      }),
      /Invalid MULTI_AGENT_BRIDGE_STATE_DIR/,
    );
  }
});

test('R8 C10 P2-4: writeTemporaryNoFollow uses bigint stats to detect inode mismatches above 2^53', t => {
  const { homeDir } = fixture(t);
  const target = path.join(homeDir, 'bigint-ino', 'config.json');
  const origFstat = fs.fstatSync;
  const origLstat = fs.lstatSync;
  let sawBigIntFstat = false;
  let sawBigIntLstat = false;

  fs.fstatSync = (fd, opts) => {
    const res = origFstat(fd, opts);
    if (opts?.bigint === true) {
      sawBigIntFstat = true;
      return new Proxy(res, {
        get(obj, prop) {
          if (prop === 'ino') return 9007199254740993n; // 2^53 + 1
          const val = obj[prop];
          return typeof val === 'function' ? val.bind(obj) : val;
        },
      });
    }
    return res;
  };
  fs.lstatSync = (file, opts) => {
    const res = origLstat(file, opts);
    if (opts?.bigint === true && path.basename(String(file)).startsWith('config.json.tmp-')) {
      sawBigIntLstat = true;
      return new Proxy(res, {
        get(obj, prop) {
          if (prop === 'ino') return 9007199254740994n; // 2^53 + 2 (same float64 as 2^53 + 1 if coerced!)
          const val = obj[prop];
          return typeof val === 'function' ? val.bind(obj) : val;
        },
      });
    }
    return res;
  };
  try {
    assert.throws(
      () => writeJsonAtomic(target, { ok: true }, { expectedPrevious: null }),
      /Refusing to write through a symbolic link or replaced temporary file/,
    );
  } finally {
    fs.fstatSync = origFstat;
    fs.lstatSync = origLstat;
  }
  assert.equal(sawBigIntFstat, true, 'writeTemporaryNoFollow must pass { bigint: true } to fstatSync');
  assert.equal(sawBigIntLstat, true, 'writeTemporaryNoFollow must pass { bigint: true } to lstatSync');
  assert.equal(fs.existsSync(target), false);
});

test('R9 C10 P1-1: grantClaudeSendPermission rolls back settings.json on post-publish failure and wraps rollback failure naming Claude settings.json', t => {
  // 1. Existing settings.json: settings.json publishes, then backup rename throws -> restores exact original bytes and rethrows original error.
  {
    const { homeDir } = fixture(t);
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const original = `${JSON.stringify({ permissions: { allow: ['Read'] }, model: 'keep' }, null, 4)}\r\n`;
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, original);

    const origRename = fs.renameSync;
    let backupRenameFailed = false;
    fs.renameSync = (from, to) => {
      if (path.basename(String(to)) === 'settings.json.previous') {
        backupRenameFailed = true;
        throw Object.assign(new Error('simulated backup rename failure'), { code: 'EIO' });
      }
      return origRename(from, to);
    };
    try {
      assert.throws(
        () => grantClaudeSendPermission({ homeDir, env: {} }),
        err => err?.code === 'EIO',
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(backupRenameFailed, true);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), original, 'settings.json must be rolled back to exact original bytes');
  }

  // 2. Absent settings.json: linkSync throws post-publish after inode landed -> rollback retries EBUSY unlink and removes settings.json.
  {
    const { homeDir } = fixture(t);
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const origLink = fs.linkSync;
    const origUnlink = fs.unlinkSync;
    let linkInjected = false;
    let unlinkAttempts = 0;

    fs.linkSync = (from, to) => {
      origLink(from, to);
      if (path.resolve(String(to)) === path.resolve(settingsPath)) {
        linkInjected = true;
        throw Object.assign(new Error('post-publish link EBUSY'), { code: 'EBUSY' });
      }
    };
    fs.unlinkSync = target => {
      if (path.resolve(String(target)) === path.resolve(settingsPath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) throw Object.assign(new Error('transient rollback unlink EBUSY'), { code: 'EBUSY' });
      }
      return origUnlink(target);
    };
    try {
      assert.throws(
        () => grantClaudeSendPermission({ homeDir, env: {}, liveUpgrade: { enabled: true, fileTimeoutMs: 500 } }),
        err => err?.code === 'EBUSY' && err.message === 'post-publish link EBUSY',
      );
    } finally {
      fs.linkSync = origLink;
      fs.unlinkSync = origUnlink;
    }
    assert.equal(linkInjected, true);
    assert.equal(unlinkAttempts, 2, 'rollback unlinkSync must retry transient sharing lock');
    assert.equal(fs.existsSync(settingsPath), false, 'newly created settings.json must be removed on post-publish rollback');
  }

  // 3. Rollback failure (external modification after publish) wraps error in InstallerError naming Claude settings.json and preserves external edit.
  {
    const { homeDir } = fixture(t);
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const original = '{"permissions":{"allow":["Read"]}}\n';
    const externalEdit = '{"permissions":{"allow":["Read"],"deny":["Bash"]}}\n';
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, original);

    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(String(to)) === 'settings.json.previous') {
        fs.writeFileSync(settingsPath, externalEdit);
        throw Object.assign(new Error('simulated backup rename failure'), { code: 'EIO' });
      }
      return origRename(from, to);
    };
    try {
      assert.throws(
        () => grantClaudeSendPermission({ homeDir, env: {} }),
        /Claude settings\.json.*changed externally/i,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), externalEdit, 'external settings edit must be preserved');
  }
});

test('R9 C10 P1-2, P2-1, P2-2: privateBackupFolder marker failure cleanup, writeTextAtomic finally retry, undoCatalog unlink retry, and prepareInstallation cleanup error non-masking', t => {
  // 1. privateBackupFolder removes empty newly created backup dir if marker write fails so future installs are not wedged.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'marker-fail', 'settings.json');
    const backupDir = path.join(path.dirname(target), '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const origWrite = fs.writeFileSync;
    let failedOnce = false;

    fs.writeFileSync = (file, ...args) => {
      if (!failedOnce && path.resolve(String(file)) === path.resolve(markerPath)) {
        failedOnce = true;
        throw Object.assign(new Error('simulated marker write EIO'), { code: 'EIO' });
      }
      return origWrite(file, ...args);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, { expectedPrevious: null }),
        err => err?.code === 'EIO',
      );
    } finally {
      fs.writeFileSync = origWrite;
    }
    assert.equal(failedOnce, true);
    assert.equal(fs.existsSync(backupDir), false, 'unmarked newly created backup dir must be removed on marker write failure');
    writeJsonAtomic(target, { ok: true }, { expectedPrevious: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
  }

  // 2. writeTextAtomic finally retries transient EBUSY when unlinking temporary staging file.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'finally-unlink-retry', 'config.json');
    const backupDir = path.join(path.dirname(target), '.multi-agent-bridge-backups');
    const origUnlink = fs.unlinkSync;
    let tmpUnlinkAttempts = 0;

    fs.unlinkSync = file => {
      const name = path.basename(String(file));
      if (name.startsWith('config.json.tmp-') && !name.endsWith('.prev')) {
        tmpUnlinkAttempts++;
        if (tmpUnlinkAttempts <= 2) throw Object.assign(new Error('transient AV lock on tmp'), { code: 'EBUSY' });
      }
      return origUnlink(file);
    };
    try {
      writeJsonAtomic(target, { retried: true }, { expectedPrevious: null, retryOptions: { enabled: true, timeoutMs: 2000 } });
    } finally {
      fs.unlinkSync = origUnlink;
    }
    assert.equal(tmpUnlinkAttempts, 3, 'writeTextAtomic finally must retry transient EBUSY unlinks');
    assert.deepEqual(fs.readdirSync(backupDir), ['.bridge-installed'], 'no stale .tmp-* file may remain');
  }

  // 3. undoCatalog retries transient EBUSY on fs.unlinkSync(marketplacePath) when priorCatalog === null.
  {
    const { homeDir, marketplacePath } = fixture(t);
    const prepared = prepareInstallation({
      sourceRoot: root,
      homeDir,
      env: {},
      codex: true,
      claude: false,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 500 },
    });
    assert.equal(fs.existsSync(marketplacePath), true);
    const origUnlink = fs.unlinkSync;
    let unlinkAttempts = 0;
    fs.unlinkSync = file => {
      if (path.resolve(String(file)) === path.resolve(marketplacePath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) throw Object.assign(new Error('transient marketplace unlink EBUSY'), { code: 'EBUSY' });
      }
      return origUnlink(file);
    };
    try {
      prepared.undo();
    } finally {
      fs.unlinkSync = origUnlink;
    }
    assert.equal(unlinkAttempts, 2, 'undoCatalog must retry transient EBUSY on marketplacePath unlink');
    assert.equal(fs.existsSync(marketplacePath), false);
  }

  // 4. prepareInstallation cleanup EBUSY on temporary stage does NOT mask original staging error.
  {
    const { homeDir } = fixture(t);
    const pluginsDir = path.join(homeDir, 'plugins');
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    let rmBlocked = false;

    fs.renameSync = (from, to) => {
      if (path.basename(String(from)).startsWith(`.${PLUGIN_NAME}.stage-`) && path.dirname(String(to)) === pluginsDir) {
        throw Object.assign(new Error('original primary stage publish EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    };
    fs.rmSync = (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        rmBlocked = true;
        throw Object.assign(new Error('cleanup EBUSY must not mask original error'), { code: 'EBUSY' });
      }
      return origRm(target, opts);
    };
    try {
      assert.throws(
        () => prepareInstallation({
          sourceRoot: root,
          homeDir,
          env: {},
          codex: false,
          claude: true,
          log() {},
          liveUpgrade: { enabled: true, fileTimeoutMs: 50 },
        }),
        err => err?.code === 'EIO' && err.message === 'original primary stage publish EIO',
      );
    } finally {
      fs.renameSync = origRename;
      fs.rmSync = origRm;
    }
    assert.equal(rmBlocked, true, 'finally must attempt removeTemporaryStage without masking staging failure');
  }
});

test('R10 C10 P1-2: privateBackupFolder unlinks partial 0-byte marker before rmdirSync on ENOSPC/EIO and preserves competing marker on EEXIST', t => {
  // 1. Partial 0-byte marker created before ENOSPC is unlinked so rmdirSync removes the backup dir and retries succeed.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'partial-marker-enospc', 'settings.json');
    const backupDir = path.join(path.dirname(target), '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const origWrite = fs.writeFileSync;
    let failedOnce = false;

    fs.writeFileSync = (file, ...args) => {
      if (!failedOnce && path.resolve(String(file)) === path.resolve(markerPath)) {
        failedOnce = true;
        origWrite(file, '', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated marker write ENOSPC'), { code: 'ENOSPC' });
      }
      return origWrite(file, ...args);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, { expectedPrevious: null }),
        err => err?.code === 'ENOSPC',
      );
    } finally {
      fs.writeFileSync = origWrite;
    }
    assert.equal(failedOnce, true);
    assert.equal(fs.existsSync(markerPath), false, 'partial 0-byte marker must be unlinked before rmdirSync');
    assert.equal(fs.existsSync(backupDir), false, 'newly created backup dir must be removed after unlinking partial marker');
    writeJsonAtomic(target, { ok: true }, { expectedPrevious: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
  }

  // 2. EEXIST from a competing writer creating the marker right after mkdirSync preserves the competing marker untouched.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'competing-marker-eexist', 'settings.json');
    const backupDir = path.join(path.dirname(target), '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const origWrite = fs.writeFileSync;
    let raced = false;

    fs.writeFileSync = (file, ...args) => {
      if (!raced && path.resolve(String(file)) === path.resolve(markerPath)) {
        raced = true;
        origWrite(file, 'competing-marker\n', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated competing EEXIST'), { code: 'EEXIST' });
      }
      return origWrite(file, ...args);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, { expectedPrevious: null }),
        err => err?.code === 'EEXIST',
      );
    } finally {
      fs.writeFileSync = origWrite;
    }
    assert.equal(raced, true);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), 'competing-marker\n', 'EEXIST must not unlink a competing writer marker');
  }
});

test('R10 C10 P2-2: prepareInstallation and installApplications propagate liveUpgrade to primary renameDirectoryWithRetry and grantPermission', async t => {
  // 1. installApplications forwards liveUpgrade to grantPermission.
  {
    const { homeDir } = fixture(t);
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} });
    const received = [];
    const customLiveUpgrade = { enabled: false, dirTimeoutMs: 12, fileTimeoutMs: 34 };
    installApplications(prepared, {
      homeDir,
      env: {},
      log() {},
      execute() { return '[]'; },
      liveUpgrade: customLiveUpgrade,
      grantPermission(opts) {
        received.push(opts);
        return { added: false, rule: CLAUDE_SEND_PERMISSION, backup: null };
      },
    });
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].liveUpgrade, customLiveUpgrade);
  }

  // 2. prepareInstallation honors liveUpgrade: { enabled: false } on primary stage renames (fails on attempt 1 without spinning).
  {
    const { homeDir } = fixture(t);
    const first = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} });
    const origRename = fs.renameSync;
    let backupAttempts = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(from)) === path.resolve(first.destination)) {
        backupAttempts++;
        throw Object.assign(new Error('primary rename EBUSY'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    };
    try {
      assert.throws(
        () => prepareInstallation({
          sourceRoot: root,
          homeDir,
          env: {},
          codex: false,
          claude: true,
          log() {},
          liveUpgrade: { enabled: false },
        }),
        err => err?.code === 'EBUSY',
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(backupAttempts, 1, 'liveUpgrade.enabled=false must not retry primary destination->backup rename');
  }

  // 3. prepareInstallation retries primary temporary->destination and undoStage backup->destination when liveUpgrade: { enabled: true }.
  {
    const { homeDir } = fixture(t);
    const first = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} });
    const origRename = fs.renameSync;
    let publishAttempts = 0;
    let restoreAttempts = 0;
    fs.renameSync = (from, to) => {
      const fromBase = path.basename(String(from));
      if (fromBase.startsWith(`.${PLUGIN_NAME}.stage-`) && path.resolve(String(to)) === path.resolve(first.destination)) {
        publishAttempts++;
        if (publishAttempts === 1) throw Object.assign(new Error('transient publish EBUSY'), { code: 'EBUSY' });
      } else if (fromBase.startsWith(`.${PLUGIN_NAME}.backup-`) && path.resolve(String(to)) === path.resolve(first.destination)) {
        restoreAttempts++;
        if (restoreAttempts === 1) throw Object.assign(new Error('transient restore EBUSY'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    };
    try {
      const second = prepareInstallation({
        sourceRoot: root,
        homeDir,
        env: {},
        codex: false,
        claude: true,
        log() {},
        liveUpgrade: { enabled: true },
      });
      second.undo();
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(publishAttempts, 2, 'liveUpgrade.enabled=true must retry primary temporary->destination rename');
    assert.equal(restoreAttempts, 2, 'liveUpgrade.enabled=true must retry primary undo backup->destination rename');
  }
});

test('R10 C10 P2-3: primary staging checks use realpathCanonical (normalizing Windows device prefixes and 8.3 short paths)', t => {
  const { homeDir } = fixture(t);
  const pluginsDir = path.join(homeDir, 'plugins');
  const destination = path.join(pluginsDir, PLUGIN_NAME);
  fs.mkdirSync(destination, { recursive: true });
  const origNative = fs.realpathSync.native;
  const origRealpath = fs.realpathSync;
  const destResolved = path.resolve(destination);
  const canonicalRepo = origNative(root);
  fs.realpathSync.native = target => {
    if (path.resolve(String(target)) === destResolved) {
      return process.platform === 'win32' ? `\\\\?\\${path.dirname(canonicalRepo)}` : path.dirname(canonicalRepo);
    }
    return origNative(target);
  };
  fs.realpathSync = Object.assign(target => {
    // Simulate JS realpathSync failing to expand an 8.3 alias like 7496~1 while realpathSync.native expands it.
    if (path.resolve(String(target)) === destResolved) {
      return path.join(path.dirname(destResolved), '7496~1', PLUGIN_NAME);
    }
    return origRealpath(target);
  }, { native: fs.realpathSync.native });
  try {
    assert.throws(
      () => prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} }),
      /The staging destination must be separate from the source repository\./,
    );
  } finally {
    fs.realpathSync = origRealpath;
    fs.realpathSync.native = origNative;
  }
});

test('R10 C10 P2-4: undoCatalog and marketplacePath write guard non-object/missing-plugins edits and check .agents/.agents/plugins parent links', t => {
  // 1. External edit replacing marketplace.json with valid JSON lacking a plugins array throws InstallerError (not TypeError) and preserves the file.
  for (const foreign of ['[]\n', 'null\n', '{"plugins":"not-an-array"}\n']) {
    const { homeDir, marketplacePath } = fixture(t);
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: true, claude: false, log() {} });
    fs.writeFileSync(marketplacePath, foreign);
    assert.throws(
      () => prepared.undo(),
      /The bridge marketplace entry changed externally and was preserved\./,
      `undoCatalog must preserve external JSON ${foreign.trim()}`,
    );
    assert.equal(fs.readFileSync(marketplacePath, 'utf8'), foreign);
  }

  // 2. Swapping .agents/plugins to a symlink before undoCatalog refuses via checkAgentsParent without unlinking through the link.
  {
    const { homeDir, marketplacePath } = fixture(t);
    const prepared = prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: true, claude: false, log() {} });
    const agentsPluginsDir = path.dirname(marketplacePath);
    const outsideDir = path.join(homeDir, 'outside-agents-plugins');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideCatalog = path.join(outsideDir, 'marketplace.json');
    fs.writeFileSync(outsideCatalog, fs.readFileSync(marketplacePath, 'utf8'));
    fs.rmSync(agentsPluginsDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, agentsPluginsDir, process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(() => prepared.undo(), /Refusing to replace a symbolic link\./);
    assert.equal(fs.existsSync(outsideCatalog), true, 'must not unlink marketplace.json through a symlinked .agents/plugins parent');
  }

  // 3. Swapping .agents/plugins to a symlink during an undoCatalog unlink retry is caught by checkAgentsParent on retry.
  {
    const { homeDir, marketplacePath } = fixture(t);
    const prepared = prepareInstallation({
      sourceRoot: root,
      homeDir,
      env: {},
      codex: true,
      claude: false,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 500 },
    });
    const agentsPluginsDir = path.dirname(marketplacePath);
    const outsideDir = path.join(homeDir, 'outside-retry-plugins');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideCatalog = path.join(outsideDir, 'marketplace.json');
    fs.writeFileSync(outsideCatalog, 'keep-me');
    const origUnlink = fs.unlinkSync;
    let swapped = false;
    fs.unlinkSync = target => {
      if (!swapped && path.resolve(String(target)) === path.resolve(marketplacePath)) {
        swapped = true;
        const relocated = path.join(homeDir, 'relocated-agents-plugins');
        fs.renameSync(agentsPluginsDir, relocated);
        fs.symlinkSync(outsideDir, agentsPluginsDir, process.platform === 'win32' ? 'junction' : 'dir');
        throw Object.assign(new Error('transient unlink EBUSY'), { code: 'EBUSY' });
      }
      return origUnlink(target);
    };
    try {
      assert.throws(() => prepared.undo(), /Refusing to replace a symbolic link\./);
    } finally {
      fs.unlinkSync = origUnlink;
    }
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(outsideCatalog, 'utf8'), 'keep-me');
  }
});

test('R13 C10 P2-1: renameDirectoryWithRetry rechecks parent and source/destination links on sharing retries across primary stage and serveRetained', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Primary temporary -> destination rename retry detects parent pluginsDir swapped to a symlink/junction.
  {
    const { homeDir } = fixture(t);
    const pluginsDir = path.join(homeDir, 'plugins');
    const destination = path.join(pluginsDir, PLUGIN_NAME);
    const outsidePlugins = path.join(homeDir, 'outside-plugins-parent');
    fs.mkdirSync(outsidePlugins, { recursive: true });
    prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} });

    const origRename = fs.renameSync;
    let publishAttempts = 0;
    fs.renameSync = (from, to) => {
      if (path.basename(String(from)).startsWith(`.${PLUGIN_NAME}.stage-`) && path.resolve(String(to)) === path.resolve(destination)) {
        publishAttempts++;
        if (publishAttempts === 1) {
          origRename(pluginsDir, path.join(homeDir, 'relocated-plugins-parent'));
          fs.symlinkSync(outsidePlugins, pluginsDir, linkType);
          throw Object.assign(new Error('transient publish EBUSY'), { code: 'EBUSY' });
        }
      }
      return origRename(from, to);
    };
    try {
      assert.throws(
        () => prepareInstallation({
          sourceRoot: root,
          homeDir,
          env: {},
          codex: false,
          claude: true,
          log() {},
          liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
        }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(publishAttempts, 1, 'checkParent must abort before second renameSync when pluginsDir becomes a link');
    assert.deepEqual(fs.readdirSync(outsidePlugins), [], 'must not move staged files into symlinked pluginsDir');
  }

  // 2. Primary destination -> backup rename retry detects source destination replaced by a symlink/junction.
  {
    const { homeDir } = fixture(t);
    const pluginsDir = path.join(homeDir, 'plugins');
    const destination = path.join(pluginsDir, PLUGIN_NAME);
    const outsideTarget = path.join(homeDir, 'outside-dest-link');
    fs.mkdirSync(outsideTarget, { recursive: true });
    prepareInstallation({ sourceRoot: root, homeDir, env: {}, codex: false, claude: true, log() {} });

    const origRename = fs.renameSync;
    let backupAttempts = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(from)) === path.resolve(destination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupAttempts++;
        if (backupAttempts === 1) {
          origRename(destination, path.join(homeDir, 'relocated-dest-stage'));
          fs.symlinkSync(outsideTarget, destination, linkType);
          throw Object.assign(new Error('transient backup EBUSY'), { code: 'EBUSY' });
        }
      }
      return origRename(from, to);
    };
    try {
      assert.throws(
        () => prepareInstallation({
          sourceRoot: root,
          homeDir,
          env: {},
          codex: false,
          claude: true,
          log() {},
          liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
        }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(backupAttempts, 1, 'refuseLink(source) must abort before second renameSync on symlinked destination');
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must not rename symlink target');
  }

  // 3. serveRetained rename retry checks pluginsDir parent link and refuses to rename through a swapped pluginsDir.
  {
    const { homeDir } = fixture(t);
    const codexHome = path.join(homeDir, '.codex');
    const env = { CODEX_HOME: codexHome };
    const first = prepareInstallation({ sourceRoot: root, homeDir, env, codex: true, claude: false, log() {} });
    const pluginsDir = path.dirname(first.destination);
    const firstVersion = JSON.parse(fs.readFileSync(path.join(first.destination, 'package.json'), 'utf8')).version;
    const retainedHolder = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-00000000000000001-${randomUUID()}`);
    const codexCacheCopy = path.join(codexHome, 'plugins', 'cache', 'personal', PLUGIN_NAME, firstVersion);
    fs.mkdirSync(path.dirname(codexCacheCopy), { recursive: true });
    fs.cpSync(first.destination, codexCacheCopy, { recursive: true });
    fs.renameSync(first.destination, retainedHolder);
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), `[plugins."${PLUGIN_NAME}@personal"]\nenabled = true\n`);

    await new Promise(resolve => setTimeout(resolve, 25));
    const second = prepareInstallation({ sourceRoot: root, homeDir, env, codex: true, claude: false, log() {} });
    assert.notEqual(
      JSON.parse(fs.readFileSync(path.join(second.destination, 'package.json'), 'utf8')).version,
      firstVersion,
    );

    const outsidePlugins = path.join(homeDir, 'outside-serve-retained');
    fs.mkdirSync(outsidePlugins, { recursive: true });
    const origRename = fs.renameSync;
    let serveRenameAttempts = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(from)) === path.resolve(retainedHolder) && path.resolve(String(to)) === path.resolve(second.destination)) {
        serveRenameAttempts++;
        if (serveRenameAttempts === 1) {
          origRename(pluginsDir, path.join(homeDir, 'relocated-serve-plugins'));
          fs.symlinkSync(outsidePlugins, pluginsDir, linkType);
          throw Object.assign(new Error('transient serveRetained EBUSY'), { code: 'EBUSY' });
        }
      }
      return origRename(from, to);
    };
    try {
      await assert.rejects(
        main(['--claude', '--codex'], {
          homeDir,
          env,
          log() {},
          liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
          execute(cmd, args) {
            if (args[0] === '--version') return '1.0.0';
            if (cmd === 'codex' && args[0] === 'features') return '[]';
            if (cmd === 'claude' && args[0] === 'plugin' && args[1] === 'list') return '[]';
            if (cmd === 'codex' && args[0] === 'plugin' && args[1] === 'add') return '{}';
            if (cmd === 'claude' && args[0] === 'plugin' && args[1] === 'marketplace') {
              throw new Error('simulated claude failure after codex update');
            }
            return '[]';
          },
        }),
        error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link\./.test(error.message),
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(serveRenameAttempts, 1, 'serveRetained checkParent must abort before second renameSync when pluginsDir becomes a link');
    assert.deepEqual(fs.readdirSync(outsidePlugins), [], 'serveRetained must not touch symlinked pluginsDir');
  }
});

test('R13 C10 P2-2: privateBackupFolder retries partial marker unlink and delete-pending rmdir with checkParent and fails closed on links or unexpected entries', t => {
  const caseFold = process.platform === 'win32' || process.platform === 'darwin';
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Transient EBUSY on partial marker unlink and delete-pending ENOTEMPTY on backupDir rmdir both retry and succeed cleanly.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'p2-2-retry-cleanup');
    const target = path.join(parentDir, 'settings.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const origWrite = fs.writeFileSync;
    const origUnlink = fs.unlinkSync;
    const origRmdir = fs.rmdirSync;
    const origReaddir = fs.readdirSync;
    let failedWrite = false;
    let unlinkAttempts = 0;
    let rmdirAttempts = 0;
    let parentChecks = 0;

    fs.writeFileSync = (file, ...args) => {
      if (!failedWrite && path.resolve(String(file)) === path.resolve(markerPath)) {
        failedWrite = true;
        origWrite(file, '', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated marker write ENOSPC'), { code: 'ENOSPC' });
      }
      return origWrite(file, ...args);
    };
    fs.unlinkSync = file => {
      if (path.resolve(String(file)) === path.resolve(markerPath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) throw Object.assign(new Error('transient AV EBUSY on partial marker'), { code: 'EBUSY' });
      }
      return origUnlink(file);
    };
    fs.rmdirSync = dir => {
      if (path.resolve(String(dir)) === path.resolve(backupDir)) {
        rmdirAttempts++;
        if (rmdirAttempts === 1) throw Object.assign(new Error('delete-pending backupDir ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return origRmdir(dir);
    };
    fs.readdirSync = (dir, opts) => {
      if (opts === undefined && path.resolve(String(dir)) === path.resolve(backupDir) && rmdirAttempts === 1) {
        return [caseFold ? '.BRIDGE-INSTALLED' : '.bridge-installed'];
      }
      return origReaddir(dir, opts);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, {
          expectedPrevious: null,
          checkParent: () => { parentChecks++; },
          retryOptions: { enabled: true, timeoutMs: 2000 },
        }),
        err => err?.code === 'ENOSPC',
      );
    } finally {
      fs.writeFileSync = origWrite;
      fs.unlinkSync = origUnlink;
      fs.rmdirSync = origRmdir;
      fs.readdirSync = origReaddir;
    }
    assert.equal(unlinkAttempts, 2, 'partial marker unlink must retry transient EBUSY');
    assert.equal(rmdirAttempts, 2, 'backupDir rmdir must retry delete-pending ENOTEMPTY for .bridge-installed');
    assert.ok(parentChecks >= 4, 'checkParent must be invoked across privateBackupFolder cleanup retries');
    assert.equal(fs.existsSync(backupDir), false, 'backupDir must be removed after retries');
    writeJsonAtomic(target, { ok: true }, { expectedPrevious: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
  }

  // 2. Parent swapped to a symlink/junction during partial marker unlink retry aborts via checkParent without unlinking outside decoy.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'p2-2-parent-swap');
    const outsideParent = path.join(homeDir, 'outside-backup-parent');
    const outsideBackupDir = path.join(outsideParent, '.multi-agent-bridge-backups');
    const outsideMarker = path.join(outsideBackupDir, '.bridge-installed');
    fs.mkdirSync(outsideBackupDir, { recursive: true });
    fs.writeFileSync(outsideMarker, 'keep-outside-marker\n');

    const target = path.join(parentDir, 'settings.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const origWrite = fs.writeFileSync;
    const origUnlink = fs.unlinkSync;
    let unlinkAttempts = 0;

    fs.writeFileSync = (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(markerPath)) {
        origWrite(file, '', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated marker write EIO'), { code: 'EIO' });
      }
      return origWrite(file, ...args);
    };
    fs.unlinkSync = file => {
      if (path.resolve(String(file)) === path.resolve(markerPath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) {
          fs.renameSync(parentDir, path.join(homeDir, 'relocated-backup-parent'));
          fs.symlinkSync(outsideParent, parentDir, linkType);
          throw Object.assign(new Error('transient EBUSY before parent swap'), { code: 'EBUSY' });
        }
      }
      return origUnlink(file);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, {
          expectedPrevious: null,
          checkParent: () => {
            if (fs.lstatSync(parentDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
              throw new Error('Refusing to replace a symbolic link.');
            }
          },
          retryOptions: { enabled: true, timeoutMs: 500 },
        }),
        err => err?.code === 'EIO',
      );
    } finally {
      fs.writeFileSync = origWrite;
      fs.unlinkSync = origUnlink;
    }
    assert.equal(unlinkAttempts, 1, 'checkParent must abort partial marker unlink before retry 2');
    assert.equal(fs.readFileSync(outsideMarker, 'utf8'), 'keep-outside-marker\n', 'must never unlink outside marker through symlinked parent');
  }

  // 3. Unexpected entry inside backupDir and competing EEXIST marker both fail closed on attempt 1 without spinning.
  {
    const { homeDir } = fixture(t);
    const target = path.join(homeDir, 'p2-2-unexpected-entry', 'settings.json');
    const backupDir = path.join(path.dirname(target), '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const strayFile = path.join(backupDir, 'user-note.txt');
    const origWrite = fs.writeFileSync;
    const origRmdir = fs.rmdirSync;
    let rmdirAttempts = 0;

    fs.writeFileSync = (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(markerPath)) {
        origWrite(file, '', { flag: 'wx', mode: 0o600 });
        origWrite(strayFile, 'keep-stray');
        throw Object.assign(new Error('simulated marker write ENOSPC'), { code: 'ENOSPC' });
      }
      return origWrite(file, ...args);
    };
    fs.rmdirSync = dir => {
      if (path.resolve(String(dir)) === path.resolve(backupDir)) rmdirAttempts++;
      return origRmdir(dir);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, { expectedPrevious: null, retryOptions: { enabled: true, timeoutMs: 500 } }),
        err => err?.code === 'ENOSPC',
      );
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmdirSync = origRmdir;
    }
    assert.equal(rmdirAttempts, 1, 'unexpected entry in backupDir must fail closed on attempt 1 without retrying');
    assert.equal(fs.readFileSync(strayFile, 'utf8'), 'keep-stray');
  }
});

test('R14 C10 P2-1: writeTextAtomic rechecks backup dir and temporary/backup links before write, publish, promotion, and cleanup retries', t => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const createPathLink = (outsideDir, outsideFile, linkPath) => {
    if (process.platform === 'win32') fs.symlinkSync(outsideDir, linkPath, 'junction');
    else fs.symlinkSync(outsideFile, linkPath, 'file');
  };

  // 1. checkBackupDir() right after privateBackupFolder aborts if backup dir became a symlink/junction before writeTemporaryNoFollow.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'r14-p2-1-after-private');
    const target = path.join(parentDir, 'config.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const markerPath = path.join(backupDir, '.bridge-installed');
    const outsideDir = path.join(homeDir, 'outside-after-private');
    fs.mkdirSync(outsideDir, { recursive: true });

    const origOpen = fs.openSync;
    let markerSeenCount = 0;
    let swapped = false;
    let tmpOpens = 0;
    fs.openSync = (file, ...args) => {
      if (path.basename(String(file)).startsWith('config.json.tmp-')) tmpOpens++;
      return origOpen(file, ...args);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { ok: true }, {
          expectedPrevious: null,
          checkParent() {
            if (!swapped && fs.existsSync(markerPath) && ++markerSeenCount === 2) {
              swapped = true;
              fs.renameSync(backupDir, path.join(homeDir, 'relocated-after-private'));
              fs.symlinkSync(outsideDir, backupDir, dirLinkType);
            }
          },
        }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.openSync = origOpen;
    }
    assert.equal(swapped, true);
    assert.equal(tmpOpens, 0, 'checkBackupDir right after privateBackupFolder must abort before writeTemporaryNoFollow');
    assert.deepEqual(fs.readdirSync(outsideDir), []);
    assert.equal(fs.existsSync(target), false);
  }

  // 2a. checkBackupDir() before fs.writeFileSync(temporaryBackup, ...) aborts if backup dir became a link after writeTemporaryNoFollow.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'r14-p2-1-before-prev-dir');
    const target = path.join(parentDir, 'config.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const outsideDir = path.join(homeDir, 'outside-before-prev-dir');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, '{"v":1}\n');

    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const origWrite = fs.writeFileSync;
    let tmpFd = null;
    let swapped = false;
    let prevWrites = 0;
    fs.openSync = (file, ...args) => {
      const fd = origOpen(file, ...args);
      if (path.basename(String(file)).startsWith('config.json.tmp-')) tmpFd = fd;
      return fd;
    };
    fs.closeSync = fd => {
      const res = origClose(fd);
      if (fd === tmpFd && !swapped) {
        swapped = true;
        fs.renameSync(backupDir, path.join(homeDir, 'relocated-before-prev-dir'));
        fs.symlinkSync(outsideDir, backupDir, dirLinkType);
      }
      return res;
    };
    fs.writeFileSync = (file, ...args) => {
      if (typeof file === 'string' && file.endsWith('.prev')) prevWrites++;
      return origWrite(file, ...args);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n' }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.openSync = origOpen;
      fs.closeSync = origClose;
      fs.writeFileSync = origWrite;
    }
    assert.equal(swapped, true);
    assert.equal(prevWrites, 0, 'checkBackupDir must abort before writing temporaryBackup');
    assert.deepEqual(fs.readdirSync(outsideDir), []);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}\n');
  }

  // 2b. refuseLink(temporaryBackup) before fs.writeFileSync(temporaryBackup, ...) and refuseLink(file) in finally both refuse a symlink at temporaryBackup.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'r14-p2-1-before-prev-file');
    const target = path.join(parentDir, 'config.json');
    const outsideDir = path.join(homeDir, 'outside-before-prev-file');
    const outsideFile = path.join(outsideDir, 'sentinel.txt');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'keep-sentinel');
    fs.writeFileSync(target, '{"v":1}\n');

    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const origWrite = fs.writeFileSync;
    const origUnlink = fs.unlinkSync;
    let tmpFd = null;
    let tmpPath = null;
    let swapped = false;
    let prevWrites = 0;
    let prevUnlinks = 0;
    fs.openSync = (file, ...args) => {
      const fd = origOpen(file, ...args);
      if (path.basename(String(file)).startsWith('config.json.tmp-')) {
        tmpFd = fd;
        tmpPath = String(file);
      }
      return fd;
    };
    fs.closeSync = fd => {
      const res = origClose(fd);
      if (fd === tmpFd && !swapped) {
        swapped = true;
        createPathLink(outsideDir, outsideFile, `${tmpPath}.prev`);
      }
      return res;
    };
    fs.writeFileSync = (file, ...args) => {
      if (typeof file === 'string' && file.endsWith('.prev')) prevWrites++;
      return origWrite(file, ...args);
    };
    fs.unlinkSync = file => {
      if (String(file).endsWith('.prev')) prevUnlinks++;
      return origUnlink(file);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n' }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.openSync = origOpen;
      fs.closeSync = origClose;
      fs.writeFileSync = origWrite;
      fs.unlinkSync = origUnlink;
    }
    assert.equal(swapped, true);
    assert.equal(prevWrites, 0, 'refuseLink(temporaryBackup) must abort before fs.writeFileSync(temporaryBackup)');
    assert.equal(prevUnlinks, 0, 'finally refuseLink(file) must not unlink symlinked temporaryBackup');
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep-sentinel');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}\n');
  }

  // 3a. Publish retryOnSharingError aborts via refuseLink(dir) if backup dir becomes a link between linkSync retries.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'r14-p2-1-publish-dir-link');
    const target = path.join(parentDir, 'config.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const outsideDir = path.join(homeDir, 'outside-publish-dir');
    fs.mkdirSync(outsideDir, { recursive: true });

    const origLink = fs.linkSync;
    let linkAttempts = 0;
    fs.linkSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        linkAttempts++;
        if (linkAttempts === 1) {
          fs.renameSync(backupDir, path.join(homeDir, 'relocated-publish-dir'));
          fs.symlinkSync(outsideDir, backupDir, dirLinkType);
          throw Object.assign(new Error('transient link EBUSY'), { code: 'EBUSY' });
        }
      }
      return origLink(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 1 }, { expectedPrevious: null, retryOptions: { enabled: true, timeoutMs: 500 } }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.linkSync = origLink;
    }
    assert.equal(linkAttempts, 1, 'publish retry must abort before second linkSync when backup dir becomes a link');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(outsideDir), []);
  }

  // 3b. Publish retryOnSharingError aborts via refuseLink(temporary) if temporary becomes a link between renameSync retries.
  {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, 'r14-p2-1-publish-tmp-link');
    const target = path.join(parentDir, 'config.json');
    const outsideDir = path.join(homeDir, 'outside-publish-tmp');
    const outsideFile = path.join(outsideDir, 'decoy.json');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, '{"decoy":true}\n');
    fs.writeFileSync(target, '{"v":1}\n');

    const origRename = fs.renameSync;
    let renameAttempts = 0;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        renameAttempts++;
        if (renameAttempts === 1) {
          origRename(src, path.join(homeDir, 'relocated-publish-tmp'));
          createPathLink(outsideDir, outsideFile, String(src));
          throw Object.assign(new Error('transient rename EBUSY'), { code: 'EBUSY' });
        }
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n', retryOptions: { enabled: true, timeoutMs: 500 } }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(renameAttempts, 1, 'publish retry must abort before second renameSync when temporary becomes a link');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}\n');
  }

  // 4a & 4b. Backup-promotion retryOnSharingError aborts via checkBackupDir() (dir swap) and refuseLink(temporaryBackup) (file swap).
  for (const kind of ['dir', 'temporaryBackup']) {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, `r14-p2-1-promote-${kind}`);
    const target = path.join(parentDir, 'config.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const backup = path.join(backupDir, 'config.json.previous');
    const outsideDir = path.join(homeDir, `outside-promote-${kind}`);
    const outsidePrev = path.join(outsideDir, 'config.json.previous');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsidePrev, 'keep-outside-backup\n');
    fs.writeFileSync(target, '{"v":1}\n');

    const origRename = fs.renameSync;
    let promoAttempts = 0;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(backup)) {
        promoAttempts++;
        if (promoAttempts === 1) {
          if (kind === 'dir') {
            origRename(backupDir, path.join(homeDir, `relocated-promote-${kind}`));
            fs.symlinkSync(outsideDir, backupDir, dirLinkType);
          } else {
            origRename(src, path.join(homeDir, `relocated-promote-${kind}`));
            createPathLink(outsideDir, outsidePrev, String(src));
          }
          throw Object.assign(new Error('transient promote EBUSY'), { code: 'EBUSY' });
        }
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n', retryOptions: { enabled: true, timeoutMs: 500 } }),
        /Refusing to replace a symbolic link\./,
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(promoAttempts, 1, `backup promotion (${kind}) must abort before retry 2`);
    assert.equal(fs.readFileSync(outsidePrev, 'utf8'), 'keep-outside-backup\n');
  }

  // 5a & 5b. finally cleanup retryOnSharingError aborts via checkBackupDir() (dir swap) and refuseLink(file) (file swap) without unlinking outside decoy.
  for (const kind of ['dir', 'file']) {
    const { homeDir } = fixture(t);
    const parentDir = path.join(homeDir, `r14-p2-1-finally-${kind}`);
    const target = path.join(parentDir, 'config.json');
    const backupDir = path.join(parentDir, '.multi-agent-bridge-backups');
    const outsideDir = path.join(homeDir, `outside-finally-${kind}`);
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, '{"v":1}\n');

    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    let unlinkAttempts = 0;
    let outsideSentinel = null;
    let swappedLinkPath = null;
    fs.renameSync = (src, dst) => {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        throw Object.assign(new Error('forced publish EIO'), { code: 'EIO' });
      }
      return origRename(src, dst);
    };
    fs.unlinkSync = file => {
      const base = path.basename(String(file));
      if (base.startsWith('config.json.tmp-') && !base.endsWith('.prev')) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) {
          outsideSentinel = path.join(outsideDir, base);
          fs.writeFileSync(outsideSentinel, 'keep-outside-cleanup-sentinel');
          if (kind === 'dir') {
            origRename(backupDir, path.join(homeDir, `relocated-finally-${kind}`));
            fs.symlinkSync(outsideDir, backupDir, dirLinkType);
          } else {
            swappedLinkPath = String(file);
            origRename(file, path.join(homeDir, `relocated-finally-${kind}`));
            createPathLink(outsideDir, outsideSentinel, swappedLinkPath);
          }
          throw Object.assign(new Error('transient finally unlink EBUSY'), { code: 'EBUSY' });
        }
      }
      return origUnlink(file);
    };
    try {
      assert.throws(
        () => writeJsonAtomic(target, { v: 2 }, { expectedPrevious: '{"v":1}\n', retryOptions: { enabled: true, timeoutMs: 500 } }),
        err => err?.code === 'EIO',
      );
    } finally {
      fs.renameSync = origRename;
      fs.unlinkSync = origUnlink;
    }
    assert.equal(unlinkAttempts, 1, `finally cleanup (${kind}) must abort before retry 2`);
    assert.ok(outsideSentinel && fs.readFileSync(outsideSentinel, 'utf8') === 'keep-outside-cleanup-sentinel');
    if (swappedLinkPath) {
      assert.equal(fs.lstatSync(swappedLinkPath).isSymbolicLink(), true, 'symlinked temporary file must not be unlinked on retry');
    }
  }
});
