import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareInstallation } from '../scripts/install.mjs';
import { buildPackages, publishPackageOutputs, zipEntries } from '../scripts/package.mjs';
import { runFixtureChild } from './fixture-child.mjs';
import { basicAuthHeader, discoverOpenCodeRegistrations } from '../lib/providers/opencode/service.mjs';
import { PLUGIN_NAME, PLUGIN_SCHEMA, MCP_SCHEMA, PORTABLE_RUNTIME_FILES, NATIVE_RUNTIME_FILES,
  antigravityPluginFiles, antigravitySidecarConfig, checkManifests, compatibilityFiles, opencodeMcpServerEntry, syncManifests, validateCanonical } from '../scripts/manifests.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, 'work');
const json = value => JSON.stringify(value, null, 2) + '\n';

function fixture(t) {
  fs.mkdirSync(work, { recursive: true });
  const directory = fs.mkdtempSync(path.join(work, 'packaging-'));
  t.after(() => {
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), fs.realpathSync(work));
    assert.ok(path.basename(actual).startsWith('packaging-'));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  return directory;
}

function copySource(t) {
  const directory = fixture(t);
  const source = path.join(directory, 'source');
  for (const relative of PORTABLE_RUNTIME_FILES) {
    const target = path.join(source, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, relative), target);
  }
  syncManifests(source);
  return { directory, source };
}

function isolatedEnv(directory) {
  // Retain machine directories used by Windows PowerShell, not the user's clients, modules or profile.
  const env = Object.fromEntries(['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'ProgramData',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432']
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const osBins = process.platform === 'win32' ? [path.join(env.SystemRoot, 'System32'),
    path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0')] : ['/usr/bin', '/bin'];
  return { ...env, PATH: [path.dirname(process.execPath), ...osBins].join(path.delimiter),
    USERPROFILE: directory, HOME: directory, LOCALAPPDATA: directory, APPDATA: directory,
    TMPDIR: directory, TEMP: directory, TMP: directory, CLAUDE_CONFIG_DIR: path.join(directory, 'claude'),
    CODEX_HOME: path.join(directory, 'codex'), MULTI_AGENT_BRIDGE_DAEMON: 'off' };
}

function unzipStored(buffer) {
  const files = new Map();
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(buffer.readUInt16LE(offset + 8), 0, 'release ZIP entries use stored data');
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    assert.ok(!files.has(name), 'ZIP must not contain duplicate names');
    const start = offset + 30 + nameLength + extraLength;
    files.set(name, buffer.subarray(start, start + size));
    offset = start + size;
  }
  assert.equal(buffer.readUInt32LE(offset), 0x02014b50, 'local entries must be followed by a central directory');
  return files;
}

test('canonical Agent Plugins metadata generates the checked-in native adapters and exact runtime subtree', () => {
  const bundle = checkManifests(root);
  assert.equal(bundle.manifest.name, 'multi-agent-bridge');
  assert.equal(bundle.manifest.version, '2.1.2');
  assert.equal(bundle.packageJson.name, 'multi-agent-bridge');
  assert.equal(bundle.packageJson.version, '2.1.2');
  assert.equal(bundle.manifest.$schema, PLUGIN_SCHEMA);
  assert.equal(bundle.mcp.$schema, MCP_SCHEMA);
  assert.equal(bundle.files['.codex-plugin/plugin.json'].name, bundle.manifest.name);
  assert.equal(bundle.files['.claude-plugin/plugin.json'].version, bundle.manifest.version);
  assert.deepEqual(bundle.files['.codex-plugin/plugin.json'].interface, bundle.manifest.extensions['com.openai'].interface);
  assert.deepEqual(bundle.manifest.extensions['com.openai'].interface.capabilities, ['Read', 'Write']);
  assert.ok(bundle.files['.codex-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env_vars.includes('CODEX_APP_TOOLS_PIPE_PATH'));
  assert.equal(bundle.mcp.mcpServers[PLUGIN_NAME].env_vars, undefined, 'portable 1.0 rejects native env_vars');
  const catalog = JSON.parse(fs.readFileSync(path.join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  assert.equal(catalog.plugins[0].source.source, 'git-subdir');
  assert.equal(catalog.plugins[0].source.path, './compatibility/native');
  const claude = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(claude.plugins[0].source, './compatibility/native');
});

// The bridge serves every Claude Code and Codex client, so no listing may read as one client's add-on:
// short texts name no client, and the long description names them all.
test('manifest and catalog texts name every supported client or none', () => {
  const { manifest, files } = checkManifests(root);
  const face = manifest.extensions['com.openai'].interface;
  const codex = files['.codex-plugin/plugin.json'];
  const catalog = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const claudeCatalog = catalog('.claude-plugin/marketplace.json');
  for (const text of [manifest.description, face.displayName, face.shortDescription, ...face.defaultPrompt,
    codex.description, codex.interface.displayName, files['.claude-plugin/plugin.json'].description,
    claudeCatalog.description, claudeCatalog.plugins[0].description, catalog('.agents/plugins/marketplace.json').interface.displayName,
  ]) assert.doesNotMatch(text, /desktop|terminal|\bcli\b|vs ?code/i, text);
  for (const text of [face.longDescription, codex.interface.longDescription]) {
    for (const client of [/desktop apps/, /IDEs/, /terminals/]) assert.match(text, client, text);
  }
  assert.ok(['claude-code', 'codex', 'antigravity', 'opencode', 'deepseek-harness'].every(keyword => manifest.keywords.includes(keyword)));
});

test('portable configuration rejects native-only fields, unknown schemas, and reserved environment overrides', () => {
  const bundle = checkManifests(root);
  for (const mutate of [
    (manifest, mcp) => { mcp.mcpServers[PLUGIN_NAME].env_vars = ['CODEX_APP_TOOLS_PIPE_PATH']; },
    (manifest, mcp) => { mcp.$schema = 'https://agent-plugins.org/schemas/2.0.0/mcp.schema.json'; },
    (manifest, mcp) => { mcp.mcpServers[PLUGIN_NAME].env = { plugin_root: 'override' }; },
    (manifest, mcp) => { mcp.mcpServers[PLUGIN_NAME].cwd = '../outside'; },
    manifest => { manifest.skills = './skills'; },
  ]) {
    const manifest = structuredClone(bundle.manifest), mcp = structuredClone(bundle.mcp);
    mutate(manifest, mcp);
    assert.throws(() => validateCanonical(manifest, mcp), /Invalid|requires/);
  }
});

test('packaging stops on manifest identity/version drift or generated native runtime drift', async t => {
  for (const [name, relative, mutate] of [
    ['package version', 'package.json', value => { value.version = '99.0.0'; }],
    ['Claude identity', '.claude-plugin/plugin.json', value => { value.name = 'another-plugin'; }],
    ['Codex command', '.codex-plugin/plugin.json', value => { value.mcpServers[PLUGIN_NAME].args = ['./unreviewed.mjs']; }],
    ['Claude command', '.claude-plugin/plugin.json', value => { value.mcpServers[PLUGIN_NAME].command = 'unreviewed'; }],
  ]) {
    await t.test(name, sub => {
      const { directory, source } = copySource(sub);
      const filename = path.join(source, relative);
      const value = JSON.parse(fs.readFileSync(filename, 'utf8'));
      mutate(value); fs.writeFileSync(filename, json(value));
      const outputDir = path.join(directory, 'output');
      assert.throws(() => buildPackages({ sourceRoot: source, outputDir }), /differs/);
      assert.equal(fs.existsSync(outputDir), false, 'drift must fail before release artifacts are written');
    });
  }
  await t.test('native source drift', sub => {
    const { directory, source } = copySource(sub);
    fs.appendFileSync(path.join(source, 'compatibility/native/lib/providers/codex/desktop.mjs'), '\n// stale copy\n');
    assert.throws(() => buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'output') }), /differs/);
  });
});

test('one manifest sync after a version bump aligns the package and the native mirror', t => {
  const { source } = copySource(t), manifest = path.join(source, 'plugin.json');
  const value = JSON.parse(fs.readFileSync(manifest, 'utf8')); value.version = '9.8.7'; fs.writeFileSync(manifest, json(value));
  syncManifests(source);
  for (const relative of ['package.json', 'compatibility/native/package.json', 'compatibility/native/.codex-plugin/plugin.json']) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(source, relative), 'utf8')).version, '9.8.7', relative);
  }
  assert.equal(checkManifests(source).manifest.version, '9.8.7');
});

test('release ZIPs contain exactly the native or portable allowlist and reproducible bytes with verified checksums', t => {
  const { directory, source } = copySource(t);
  const packageFile = path.join(source, 'package.json');
  const local = JSON.parse(fs.readFileSync(packageFile));
  const marker = 'local-npm-only';
  local.config = { token: marker };
  local.publishConfig = { registry: `https://${marker}.invalid` };
  local.repository.url = local.homepage = local.bugs.url = local.publishConfig.registry;
  fs.writeFileSync(packageFile, json(local));
  syncManifests(source);
  assert.equal(fs.readFileSync(path.join(source, 'compatibility/native/package.json'), 'utf8').includes(marker), false);
  assert.ok(fs.readFileSync(packageFile, 'utf8').includes(marker), 'local settings remain in the checkout');
  fs.writeFileSync(path.join(source, 'credentials.key'), 'not-a-real-secret');
  fs.writeFileSync(path.join(source, 'state.json'), '{"local":"not-for-release"}');
  const first = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'first') });
  const second = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'second') });
  assert.deepEqual(first.archives.map(filename => path.basename(filename)), [
    `multi-agent-bridge-${first.version}.zip`,
    `multi-agent-bridge-marketplace-${first.version}.zip`,
    `multi-agent-bridge-portable-${first.version}.zip`,
  ]);
  for (let index = 0; index < first.archives.length; index++) {
    assert.equal(fs.readFileSync(first.archives[index]).includes(marker), false);
    assert.deepEqual(fs.readFileSync(first.archives[index]), fs.readFileSync(second.archives[index]));
  }
  const native = unzipStored(fs.readFileSync(first.archives[0]));
  assert.equal(first.entries, 76);
  assert.equal(NATIVE_RUNTIME_FILES.length, 76);
  assert.deepEqual([...native.keys()].sort(), [...NATIVE_RUNTIME_FILES].sort());
  for (const agFile of ['docs/REFERENCE.md', 'hooks/antigravity-caller.mjs', 'lib/child-env.mjs', 'lib/diagnostics.mjs', 'lib/node-debug.mjs',
    'lib/peer-framing.mjs', 'lib/provider-ids.mjs', 'lib/providers/index.mjs',
    'lib/providers/antigravity/binary.mjs', 'lib/providers/antigravity/caller.mjs',
    'lib/providers/antigravity/client.mjs', 'lib/providers/antigravity/host.mjs',
    'lib/providers/antigravity/index.mjs', 'lib/providers/claude/index.mjs', 'lib/providers/codex/index.mjs',
    'lib/providers/dsh/index.mjs', 'lib/providers/dsh/plugin.mjs',
    'lib/providers/dsh/runtime.mjs', 'lib/providers/dsh/transport.mjs',
    'lib/providers/opencode/binary.mjs', 'lib/providers/opencode/caller.mjs',
    'lib/providers/opencode/client.mjs', 'lib/providers/opencode/index.mjs', 'lib/providers/opencode/service.mjs',
    'scripts/antigravity-host.mjs', 'scripts/diagnostics.mjs', 'scripts/install-dsh.mjs']) {
    assert.ok(native.has(agFile), `native archive must include ${agFile}`);
  }
  assert.equal(native.has('plugin.json'), false);
  assert.equal(native.has('mcp.json'), false);
  const { modules } = JSON.parse(native.get('hooks/hooks.json'));
  assert.deepEqual(modules, ['./receive.js']);
  assert.ok(native.has(path.posix.join('hooks', modules[0])));
  assert.deepEqual(JSON.parse(native.get('.codex-plugin/plugin.json')).hooks, { hooks: {} });
  assert.equal(JSON.parse(native.get('.claude-plugin/plugin.json')).userConfig.receivePeerMessages.default, true);
  assert.equal(JSON.parse(native.get('config/plugin-source.json').toString()).version, first.version);
  assert.equal(JSON.parse(native.get('config/plugin-source.json').toString()).name, 'multi-agent-bridge');
  const nativePackage = JSON.parse(native.get('package.json'));
  assert.equal(nativePackage.name, 'multi-agent-bridge');
  assert.equal(nativePackage.scripts, undefined, 'runtime does not advertise source-only commands');
  const marketplace = unzipStored(fs.readFileSync(first.archives[1]));
  assert.deepEqual([...marketplace.keys()].sort(), [
    '.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json',
    ...NATIVE_RUNTIME_FILES.map(relative => `plugins/${PLUGIN_NAME}/${relative}`),
  ].sort());
  const codexCatalog = JSON.parse(marketplace.get('.agents/plugins/marketplace.json').toString());
  assert.equal(codexCatalog.plugins[0].source.path, `./plugins/${PLUGIN_NAME}`);
  const portable = unzipStored(fs.readFileSync(first.archives[2]));
  assert.deepEqual([...portable.keys()].sort(), [...PORTABLE_RUNTIME_FILES].sort());
  assert.equal(JSON.parse(portable.get('plugin.json').toString()).version, first.version);
  assert.deepEqual(JSON.parse(portable.get('plugin.json')).extensions['com.openai'].hooks, { hooks: {} });
  assert.equal(JSON.parse(portable.get('mcp.json').toString()).mcpServers[PLUGIN_NAME].type, 'stdio');
  assert.equal(JSON.parse(portable.get('package.json')).scripts, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(source, 'package.json'))).scripts.package, 'node scripts/package.mjs');
  assert.equal(native.has('.mcp.json'), false);
  assert.equal(portable.has('.mcp.json'), false);
  const sums = fs.readFileSync(first.sha256, 'utf8').trim().split('\n');
  assert.deepEqual(sums, first.archives.map(filename => `${createHash('sha256').update(fs.readFileSync(filename)).digest('hex')}  ${path.basename(filename)}`));
});

test('Claude MCP is plugin-only and forwards nonsecret context with supported env mappings', () => {
  assert.equal(fs.existsSync(path.join(root, '.mcp.json')), false);
  const { files, manifest } = checkManifests(root);
  const claude = files['.claude-plugin/plugin.json'].mcpServers[PLUGIN_NAME];
  assert.deepEqual(claude.args, ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs', `--plugin-version=${manifest.version}`]);
  assert.equal(claude.env_vars, undefined);
  for (const name of ['CLAUDE_CONFIG_DIR', 'MULTI_AGENT_BRIDGE_REGISTRY_DIR', 'CODEX_HOME',
    'MULTI_AGENT_BRIDGE_CODEX_BIN', 'MULTI_AGENT_BRIDGE_DAEMON', 'MULTI_AGENT_BRIDGE_SSH_HOST',
    'MULTI_AGENT_BRIDGE_STATE_DIR', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST',
    'MULTI_AGENT_BRIDGE_OPENCODE_URL', 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
    'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', 'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
    'MULTI_AGENT_BRIDGE_LOG',
    'CLAUDE_CODE_MESSAGING_SOCKET']) {
    assert.equal(claude.env[name], '${' + name + ':-}');
  }
  assert.doesNotMatch(JSON.stringify(claude), /TOKEN|PASSWORD|API_KEY/);
  const codexVars = files['.codex-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env_vars;
  for (const name of ['MULTI_AGENT_BRIDGE_OPENCODE_URL', 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
    'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', 'MULTI_AGENT_BRIDGE_OPENCODE_BIN', 'MULTI_AGENT_BRIDGE_LOG']) {
    assert.ok(codexVars.includes(name), `Codex env_vars must include ${name}`);
  }
  assert.doesNotMatch(JSON.stringify(codexVars), /TOKEN|PASSWORD|API_KEY/);
});

test('Codex projects a custom OpenCode state directory and service file without forwarding passwords', t => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json')));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json')));
  const server = compatibilityFiles(manifest, mcp)['.codex-plugin/plugin.json'].mcpServers[PLUGIN_NAME];
  const home = fixture(t);
  const state = path.join(home, 'custom state');
  const file = path.join(state, 'opencode', 'service.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, json({ url: 'http://127.0.0.1:4141', pid: process.pid, password: 'fixture' }));
  const host = { HOME: home, USERPROFILE: home, XDG_STATE_HOME: state,
    MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: 'private-a', OPENCODE_SERVER_PASSWORD: 'private-b' };
  const discover = () => {
    const env = Object.fromEntries(Object.entries(host).filter(([name]) => server.env_vars.includes(name)));
    return discoverOpenCodeRegistrations({ env: { ...env, ...server.env } }).registrations[0];
  };
  assert.equal(discover()?.authHeader, basicAuthHeader('opencode', 'fixture'));
  delete host.XDG_STATE_HOME;
  host.MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE = file;
  assert.equal(discover()?.source, 'file');
  host.MULTI_AGENT_BRIDGE_OPENCODE_URL = 'http://127.0.0.1:4242';
  assert.equal(discover()?.source, 'env');
  assert.equal(discover()?.authHeader, basicAuthHeader('opencode', ''));
});

test('publication metadata permits only bundled asset references and reviewed public links', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json')));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json')));
  assert.doesNotThrow(() => validateCanonical(manifest, mcp));
  const marker = 'synthetic-private';
  for (const [field, value] of [
    ['logo', `/${marker}/logo.svg`],
    ['logoDark', `C:\\${marker}\\logo.svg`],
    ['composerIcon', `\\\\${marker}\\share\\logo.svg`],
    ['composerIconDark', './../assets/bridge-dark.svg'],
    ['logo', './assets/not-bundled.svg'],
    ['logo', './scripts/mcp.mjs'],
    ['logo', 'https://example.invalid/logo.svg'],
    ['screenshots', [`/${marker}/screenshot.png`]],
    ['displayName', { path: `/${marker}/name` }],
    ['defaultPrompt', [{ path: `/${marker}/prompt` }]],
    ['websiteURL', `file:///${marker}/index.html`],
    ['supportURL', `https://localhost/${marker}`],
    ['privacyPolicyURL', `https://github.com/${marker}/privacy`],
    ['termsOfServiceURL', `${manifest.extensions['com.openai'].interface.termsOfServiceURL}?token=${marker}`],
  ]) {
    const candidate = structuredClone(manifest);
    candidate.extensions['com.openai'].interface[field] = value;
    assert.throws(() => validateCanonical(candidate, mcp), error =>
      /interface/.test(error.message) && !error.message.includes(marker), field);
  }
  for (const mutate of [
    value => { value.extensions[marker] = { path: `/${marker}/source` }; },
    value => { value.extensions['com.openai'].path = `/${marker}/source`; },
    value => { value.extensions['com.openai'].hooks = './hooks/hooks.json'; },
    value => { value.homepage = `/${marker}/index.html`; },
    value => { value.repository = `https://${marker}.example.invalid/repo`; },
    value => { value.author.url = `file:///${marker}/author`; },
  ]) {
    const candidate = structuredClone(manifest);
    mutate(candidate);
    assert.throws(() => validateCanonical(candidate, mcp), error =>
      /extensions|homepage|repository|author\.url/.test(error.message) && !error.message.includes(marker));
  }
});

test('publication gates reject even an aligned native adapter with a private logo path', t => {
  const source = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json')));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json')));
  const adapters = compatibilityFiles(manifest, mcp);
  const marker = 'synthetic-private';
  const logo = `C:\\${marker}\\logo.svg`;
  for (const [relative, value] of Object.entries({ ...adapters, 'config/plugin-source.json': manifest,
    'config/mcp-source.json': mcp, 'package.json': { name: 'multi-agent-bridge', version: manifest.version } })) {
    const filename = path.join(source, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, json(value));
  }
  const configPath = path.join(source, 'config/mcp-source.json');
  const configuredMcp = structuredClone(mcp);
  const env = { CODEX_HOME: `C:\\${marker}\\codex` };
  configuredMcp.mcpServers[PLUGIN_NAME].env = env;
  fs.writeFileSync(configPath, json(configuredMcp));
  assert.deepEqual(checkManifests(source, { allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env, env);
  assert.throws(() => checkManifests(source), /release MCP environment/);
  fs.writeFileSync(configPath, json(mcp));

  manifest.extensions['com.openai'].interface.logo = logo;
  adapters['.codex-plugin/plugin.json'].interface.logo = logo;
  fs.writeFileSync(path.join(source, 'config/plugin-source.json'), json(manifest));
  fs.writeFileSync(path.join(source, '.codex-plugin/plugin.json'), json(adapters['.codex-plugin/plugin.json']));
  const rejectsLogo = error => /interface\.logo/.test(error.message) && !error.message.includes(marker);
  assert.throws(() => checkManifests(source), rejectsLogo);
  assert.throws(() => syncManifests(source), rejectsLogo); // Native-source fixture: no generated mirror.
  for (const [relative, value] of Object.entries(adapters)) {
    assert.equal(fs.readFileSync(path.join(source, relative), 'utf8'), json(value));
  }
  fs.writeFileSync(path.join(source, 'plugin.json'), json(manifest));
  fs.writeFileSync(path.join(source, 'mcp.json'), json(mcp));
  const outputDir = path.join(source, 'output');
  assert.throws(() => buildPackages({ sourceRoot: source, outputDir }), rejectsLogo);
  assert.equal(fs.existsSync(outputDir), false);
});

test('release gates reject private canonical env before writing or echoing it; local install may read path overrides', t => {
  const { directory, source } = copySource(t);
  const serverFile = path.join(source, 'mcp.json');
  const mcp = JSON.parse(fs.readFileSync(serverFile));
  const server = mcp.mcpServers[PLUGIN_NAME];
  const marker = 'synthetic-private-marker';
  const adapter = path.join(source, '.claude-plugin/plugin.json');
  const before = fs.readFileSync(adapter);
  server.env = { MULTI_AGENT_BRIDGE_STATE_DIR: path.join(directory, marker, 'state') };
  fs.writeFileSync(serverFile, json(mcp));
  const local = checkManifests(source, { checkNative: false, allowConfiguredSource: true });
  assert.deepEqual(local.mcp.mcpServers[PLUGIN_NAME].env, server.env);
  const prepared = prepareInstallation({ sourceRoot: source, homeDir: path.join(directory, 'profile'), env: {}, codex: false });
  assert.equal(prepared.stateDir, server.env.MULTI_AGENT_BRIDGE_STATE_DIR);
  for (const name of ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    const launch = JSON.parse(fs.readFileSync(path.join(prepared.destination, name))).mcpServers[PLUGIN_NAME];
    assert.equal(launch.env.MULTI_AGENT_BRIDGE_STATE_DIR, prepared.stateDir);
  }
  const outputDir = path.join(directory, 'output');
  for (const action of [() => checkManifests(source), () => syncManifests(source), () => buildPackages({ sourceRoot: source, outputDir })]) {
    assert.throws(action, error => /release.*MCP environment/i.test(error.message) && !error.message.includes(marker));
  }
  assert.deepEqual(fs.readFileSync(adapter), before);
  assert.equal(fs.existsSync(outputDir), false);
  for (const env of [{ CLAUDE_CODE_MESSAGING_TOKEN: marker }, { CODEX_HOME: '${ANTHROPIC_API_KEY}' }]) {
    server.env = env;
    fs.writeFileSync(serverFile, json(mcp));
    assert.throws(() => checkManifests(source, { checkNative: false, allowConfiguredSource: true }),
      error => /local MCP environment/i.test(error.message) && !error.message.includes(marker));
  }
  fs.writeFileSync(serverFile, `{"env":"${marker}`);
  assert.throws(() => checkManifests(source), error => /Invalid JSON.*mcp\.json/.test(error.message) && !error.message.includes(marker));
});

test('release gates refuse env overrides in native source adapters without replacing them', t => {
  const { directory, source } = copySource(t);
  for (const file of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'compatibility/native/config/mcp-source.json']) {
    const filename = path.join(source, file);
    const before = fs.readFileSync(filename);
    const config = JSON.parse(before);
    config.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_SSH_HOST: 'synthetic-private-alias' };
    const privateConfig = json(config);
    fs.writeFileSync(filename, privateConfig);
    const outputDir = path.join(directory, 'output');
    for (const action of [() => checkManifests(source), () => syncManifests(source), () => buildPackages({ sourceRoot: source, outputDir })]) {
      assert.throws(action, error => /differs|release MCP environment/.test(error.message) && !error.message.includes('synthetic-private'));
    }
    assert.equal(fs.readFileSync(filename, 'utf8'), privateConfig);
    assert.equal(fs.existsSync(outputDir), false);
    fs.writeFileSync(filename, before);
  }
});

test('duplicate JSON members cannot hide private overrides in the bytes shipped to plugin hosts', t => {
  const { directory, source } = copySource(t);
  const outputDir = path.join(directory, 'output');
  for (const relative of ['mcp.json', '.claude-plugin/plugin.json']) {
    const file = path.join(source, relative);
    const original = fs.readFileSync(file, 'utf8');
    const ambiguous = original.replace('"mcpServers": {',
      '"mcpServers": {"multi-agent-bridg\\u0065":{"env":{"CODEX_HOME":"synthetic-private"}},');
    fs.writeFileSync(file, ambiguous);
    for (const action of [() => checkManifests(source), () => syncManifests(source), () => buildPackages({ sourceRoot: source, outputDir })]) {
      assert.throws(action, error => /Duplicate JSON member/.test(error.message) && !error.message.includes('synthetic-private'));
    }
    assert.equal(fs.readFileSync(file, 'utf8'), ambiguous);
    assert.equal(fs.existsSync(outputDir), false);
    fs.writeFileSync(file, original);
  }
});

test('local MCP source and generated OpenCode entries refuse credentials in URL and username overrides', t => {
  const { source } = copySource(t);
  const config = path.join(source, 'mcp.json');
  const mcp = JSON.parse(fs.readFileSync(config));
  for (const env of [
    { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://user:synthetic-private@127.0.0.1:4096' },
    { MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'user:synthetic-private' },
  ]) {
    mcp.mcpServers[PLUGIN_NAME].env = env;
    fs.writeFileSync(config, json(mcp));
    const refused = error => /nonsecret/.test(error.message) && !error.message.includes('synthetic-private');
    assert.throws(() => checkManifests(source, { checkNative: false, allowConfiguredSource: true }), refused);
    assert.throws(() => opencodeMcpServerEntry({ mcpScriptPath: '/opt/bridge/scripts/mcp.mjs', env }), refused);
  }
});

function stagedOutputs(t) {
  const destination = fixture(t);
  const staging = path.join(destination, 'staging');
  for (const [dir, value] of [[destination, 'old'], [staging, 'new']]) {
    fs.mkdirSync(path.join(dir, 'marketplace'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'marketplace', 'marker'), value);
  }
  const files = ['first.zip', 'second.zip', 'third.zip', 'index'].map(name => ({ name, data: 'new' }));
  for (const { name } of files) {
    if (name !== 'third.zip') fs.writeFileSync(path.join(destination, name), 'old');
  }
  return { destination, staging, publish: () => publishPackageOutputs(destination, staging, files) };
}

for (const failing of ['second.zip', 'marketplace']) {
  test(`package publication restores all prior outputs after a failed ${failing} rename`, t => {
    const { destination, staging, publish } = stagedOutputs(t);
    const rename = fs.renameSync;
    const code = failing === 'second.zip' ? 'EBUSY' : 'EIO';
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === path.join(staging, failing)) throw Object.assign(new Error('fixture lock'), { code });
      return rename(from, to);
    });
    assert.throws(publish, { code });
    assert.deepEqual(fs.readdirSync(destination).sort(), ['first.zip', 'index', 'marketplace', 'second.zip', 'staging']);
    for (const name of ['first.zip', 'second.zip', 'index', 'marketplace/marker']) {
      assert.equal(fs.readFileSync(path.join(destination, name), 'utf8'), 'old');
    }
  });
}

test('package publication stages files before replacement and retries transient Windows locks', t => {
  const { destination, staging, publish } = stagedOutputs(t);
  const write = fs.writeFileSync;
  let attempts = 0;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (file === path.join(staging, 'second.zip')) {
      assert.equal(fs.readFileSync(path.join(destination, 'first.zip'), 'utf8'), 'old');
      attempts++;
      if (process.platform === 'win32' && attempts === 1) throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
    }
    return write(file, ...args);
  });
  publish();
  assert.equal(attempts, process.platform === 'win32' ? 2 : 1);
  for (const name of ['first.zip', 'second.zip', 'third.zip', 'index', 'marketplace/marker']) {
    assert.equal(fs.readFileSync(path.join(destination, name), 'utf8'), 'new');
  }
});

test('manifest sync and package output refuse linked destinations before overwriting unrelated files', t => {
  const { directory, source } = copySource(t);
  const outputDir = path.join(directory, 'output');
  fs.mkdirSync(outputDir);
  const unrelated = path.join(directory, 'unrelated');
  fs.writeFileSync(unrelated, 'preserve');
  fs.linkSync(unrelated, path.join(outputDir, 'SHA256SUMS'));
  assert.throws(() => buildPackages({ sourceRoot: source, outputDir }), /linked/);
  assert.deepEqual(fs.readdirSync(outputDir), ['SHA256SUMS']);
  const mirrorFile = path.join(source, 'compatibility/native/README.md');
  fs.unlinkSync(mirrorFile);
  fs.linkSync(unrelated, mirrorFile);
  assert.throws(() => syncManifests(source), /linked/);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'preserve');

  const adapter = path.join(source, '.codex-plugin');
  fs.renameSync(adapter, path.join(directory, 'saved-adapter'));
  fs.symlinkSync(outputDir, adapter, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.throws(() => syncManifests(source), /linked/);
    assert.equal(fs.existsSync(path.join(outputDir, 'plugin.json')), false);
  } finally { fs.unlinkSync(adapter); }
});

test('Antigravity sidecar needs a local literal launch path', () => {
  for (const installRoot of ['//host/share', '\\\\host\\share', '\\rooted', 'D:relative', '/tmp/${HOME}', '/opt/bad\nname', '/opt/bad\0name']) {
    assert.throws(() => antigravitySidecarConfig({ installRoot }), /local absolute/);
  }
  assert.deepEqual(antigravitySidecarConfig({ installRoot: '/' }).args, ['/scripts/antigravity-host.mjs']);
});

test('a root project MCP file blocks release rather than being read or overwritten', t => {
  const { source } = copySource(t);
  const projectMcp = path.join(source, '.mcp.json');
  fs.writeFileSync(projectMcp, 'synthetic-private-project-config');
  for (const action of [() => checkManifests(source), () => syncManifests(source)]) {
    assert.throws(action, error => /root \.mcp\.json/.test(error.message) && !error.message.includes('synthetic-private'));
  }
  assert.equal(fs.readFileSync(projectMcp, 'utf8'), 'synthetic-private-project-config');
});

test('manifest and package commands run through a linked entry with preserve-symlinks-main', async t => {
  const { directory, source } = copySource(t);
  fs.copyFileSync(path.join(root, 'scripts/package.mjs'), path.join(source, 'scripts/package.mjs'));
  const link = path.join(directory, 'linked source');
  fs.symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const [script, args, output] of [['manifests.mjs', ['--check'], /are aligned/], ['package.mjs', [], /"archives"/]]) {
    const entry = path.join(link, 'scripts', script);
    const options = { cwd: directory, env: isolatedEnv(directory), idleMs: 15_000 };
    const launch = await runFixtureChild(['--preserve-symlinks-main', entry, ...args],
      { ...options, outputDir: source });
    assert.equal(launch.code, 0, `linked ${script} launch failed`);
    assert.ok(output.test(launch.stdout), `missing ${script} success output`);
    const imported = await runFixtureChild(['--input-type=module', '-e',
      `await import(${JSON.stringify(new URL(`./scripts/${script}`, pathToFileURL(`${link}${path.sep}`)).href)});`, 'nonexistent-entry'],
    options);
    assert.equal(imported.code, 0, `importing ${script} failed`);
    assert.equal(imported.stdout, '');
  }
});

test('ZIP writer rejects duplicate names and paths that escape the archive root', () => {
  for (const name of ['../escape', '/absolute', 'C:/drive', 'dir/../escape', 'dir\\file', './file', 'double//separator', 'nul\0file']) {
    assert.throws(() => zipEntries([{ name, data: Buffer.from('hello') }]), /safe relative paths/);
  }
  assert.throws(() => zipEntries([{ name: 'file', data: 'a' }, { name: 'file', data: 'b' }]), /unique/);
  const zip = zipEntries([{ name: 'file', data: Buffer.from('hello') }]);
  assert.equal(zip.readUInt32LE(14), 0x3610a686, 'known CRC-32 for hello');
});

test('portable archive expands PLUGIN_ROOT to a cached Unicode installation and starts MCP from an unrelated cwd', async t => {
  const { directory, source } = copySource(t);
  const built = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'output') });
  const cache = path.join(directory, 'cached plugin copy', 'plugin café');
  for (const [relative, data] of unzipStored(fs.readFileSync(built.archives[2]))) {
    const target = path.join(cache, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data);
  }
  const config = JSON.parse(fs.readFileSync(path.join(cache, 'mcp.json'), 'utf8')).mcpServers[PLUGIN_NAME];
  const dataDirectory = path.join(directory, 'plugin-data');
  const unrelated = path.join(directory, 'unrelated project');
  fs.mkdirSync(unrelated); fs.mkdirSync(dataDirectory);
  const expand = value => value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, name) => name === 'ROOT' ? cache : dataDirectory);
  assert.equal(expand(config.cwd), cache);
  const env = { ...isolatedEnv(directory), PLUGIN_ROOT: cache, PLUGIN_DATA: dataDirectory };
  const child = spawn(config.command, config.args.map(expand), { cwd: unrelated, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const result = await new Promise((resolve, reject) => {
    let stdout = '';
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Portable MCP startup timeout')); }, 10_000);
    child.stdout.setEncoding('utf8'); child.stderr.resume();
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); code === 0 ? resolve(stdout) : reject(new Error('Portable MCP failed to start')); });
    child.stdin.end([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'portable-startup-test', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
    ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
  });
  const replies = result.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.find(reply => reply.id === 1).result.serverInfo.version, built.version);
  assert.deepEqual(replies.find(reply => reply.id === 2).result.tools.map(tool => tool.name).sort(),
    ['bridge_doctor', 'bridge_panel', 'list_conversations', 'list_deliveries', 'panel_history', 'panel_retry_notice', 'panel_send', 'send']);
  assert.equal(fs.existsSync(path.join(directory, '.local/share', 'multi-agent-bridge')), false, 'probe must not register a real app endpoint');
});

function probeInitialize(command, args, { cwd, env }) {
  const request = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'packaging-test', version: '0' } } })}\n`;
  const result = spawnSync(command, args, { cwd, env, input: request, encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(result.status, 0, 'packaged MCP did not initialize');
  return JSON.parse(result.stdout).result.serverInfo.version;
}

test('the generated native runtime starts from an unrelated cwd and reports the packaged version', t => {
  const directory = fixture(t);
  const script = fileURLToPath(new URL('../compatibility/native/scripts/mcp.mjs', import.meta.url));
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
  assert.equal(probeInitialize(process.execPath, [script], { cwd: directory, env: isolatedEnv(directory) }), version);
});

test('the native archive installer stages an inline Claude server that starts from an unrelated cwd', async t => {
  const { directory, source } = copySource(t);
  const built = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'output') });
  const unpacked = path.join(directory, 'unpacked plugin café');
  const profile = path.join(directory, 'synthetic profile');
  fs.mkdirSync(profile);
  for (const [relative, data] of unzipStored(fs.readFileSync(built.archives[0]))) {
    const target = path.join(unpacked, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data);
  }
  const env = isolatedEnv(profile);
  const prepared = await runFixtureChild([path.join(unpacked, 'scripts/install.mjs'), '--claude', '--prepare-only'],
    { cwd: directory, env, idleMs: 15_000, outputDir: profile });
  assert.equal(prepared.code, 0, 'archive installer failed');
  const installed = path.join(profile, 'plugins', PLUGIN_NAME);
  assert.equal(fs.existsSync(path.join(installed, '.mcp.json')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(installed, '.claude-plugin/plugin.json')));
  const server = manifest.mcpServers[PLUGIN_NAME];
  const expand = value => value.replaceAll('${CLAUDE_PLUGIN_ROOT}', installed)
    .replace(/\$\{([A-Z_]+):-\}/g, (_, name) => env[name] ?? '');
  const forwarded = Object.fromEntries(Object.entries(server.env).map(([name, value]) => [name, expand(value)]));
  assert.match(manifest.version, /\+codex\./);
  assert.equal(probeInitialize(server.command, server.args.map(expand), { cwd: directory, env: { ...env, ...forwarded } }), manifest.version);
  const configured = checkManifests(installed, { allowConfiguredSource: true });
  assert.equal(configured.manifest.version, manifest.version);
  assert.equal(configured.packageJson.scripts, undefined);
  const forbiddenOutput = path.join(directory, 'must-not-package');
  assert.throws(() => buildPackages({ sourceRoot: installed, outputDir: forbiddenOutput }), /release MCP environment/i);
  assert.throws(() => buildPackages({ sourceRoot: unpacked, outputDir: forbiddenOutput }), /clean source checkout/);
  assert.equal(fs.existsSync(forbiddenOutput), false);
});

test('the native archive installer stages an Antigravity plugin and sidecar whose MCP starts from an unrelated cwd', async t => {
  const { directory, source } = copySource(t);
  const built = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'output') });
  const unpacked = path.join(directory, 'unpacked antigravity café');
  const profile = path.join(directory, 'antigravity profile');
  fs.mkdirSync(profile);
  for (const [relative, data] of unzipStored(fs.readFileSync(built.archives[0]))) {
    const target = path.join(unpacked, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data);
  }
  const env = isolatedEnv(profile);
  const installedRun = await runFixtureChild([path.join(unpacked, 'scripts/install.mjs'), '--antigravity'],
    { cwd: directory, env, idleMs: 15_000, outputDir: profile });
  assert.equal(installedRun.code, 0, 'archive installer failed');

  const agConfigDir = path.join(profile, '.gemini', 'config');
  const agPluginDir = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
  const agSidecarPath = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
  assert.equal(fs.existsSync(path.join(agConfigDir, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(agConfigDir, 'user_config.json')), false);

  const agPlugin = JSON.parse(fs.readFileSync(path.join(agPluginDir, 'plugin.json'), 'utf8'));
  assert.equal(agPlugin.name, PLUGIN_NAME);
  assert.equal(agPlugin.version, built.version);
  assert.equal(agPlugin.displayName, 'Multi-Agent Bridge');
  assert.equal(agPlugin.logo, 'assets/bridge.svg');

  const agMcp = JSON.parse(fs.readFileSync(path.join(agPluginDir, 'mcp_config.json'), 'utf8'));
  const agServer = agMcp.mcpServers[PLUGIN_NAME];
  assert.equal(agServer.command, 'node');
  assert.deepEqual(agServer.args, ['${PLUGIN_ROOT}/scripts/mcp.mjs']);
  assert.equal(agServer.env.MULTI_AGENT_BRIDGE_CLIENT, 'antigravity');
  assert.equal(agServer.env.MULTI_AGENT_BRIDGE_INSTALL_ROOT, agPluginDir);

  const agHooks = JSON.parse(fs.readFileSync(path.join(agPluginDir, 'hooks.json'), 'utf8'));
  assert.equal(agHooks['multi-agent-bridge-caller'].SessionStart[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(agHooks['multi-agent-bridge-caller'].PreInvocation[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(agHooks['multi-agent-bridge-caller'].PreToolUse[0].matcher, 'call_mcp_tool');
  assert.equal(agHooks['multi-agent-bridge-caller'].PreToolUse[0].hooks[0].command, 'node ./hooks/antigravity-caller.mjs --event=PreToolUse');

  const agSidecar = JSON.parse(fs.readFileSync(agSidecarPath, 'utf8'));
  assert.equal(agSidecar.command, 'node');
  assert.equal(agSidecar.args[0], `${agPluginDir.replace(/\\/g, '/')}/scripts/antigravity-host.mjs`);
  assert.equal(fs.existsSync(agSidecar.args[0]), true);

  const resolvedArgs = agServer.args.map(arg => arg.replaceAll('${PLUGIN_ROOT}', agPluginDir));
  assert.equal(
    probeInitialize(agServer.command, resolvedArgs, { cwd: directory, env: { ...env, ...agServer.env } }),
    built.version,
  );
});

test('the native archive installer stages an OpenCode runtime, skill, and opencode.json whose MCP starts from an unrelated cwd', async t => {
  const { directory, source } = copySource(t);
  const built = buildPackages({ sourceRoot: source, outputDir: path.join(directory, 'output') });
  const unpacked = path.join(directory, 'unpacked opencode café');
  const profile = path.join(directory, 'opencode profile');
  fs.mkdirSync(profile);
  for (const [relative, data] of unzipStored(fs.readFileSync(built.archives[0]))) {
    const target = path.join(unpacked, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data);
  }
  const env = isolatedEnv(profile);
  const installedRun = await runFixtureChild([path.join(unpacked, 'scripts/install.mjs'), '--opencode'],
    { cwd: directory, env, idleMs: 15_000, outputDir: profile });
  assert.equal(installedRun.code, 0, 'archive installer failed');

  // Deleting the unpacked source must not affect the staged OpenCode runtime.
  fs.rmSync(unpacked, { recursive: true, force: true });

  const ocConfigDir = path.join(profile, '.config', 'opencode');
  const ocRuntimeDir = path.join(ocConfigDir, PLUGIN_NAME);
  const ocConfig = JSON.parse(fs.readFileSync(path.join(ocConfigDir, 'opencode.json'), 'utf8'));
  assert.equal(ocConfig.$schema, 'https://opencode.ai/config.json');
  const ocServer = ocConfig.mcp.servers[PLUGIN_NAME];
  assert.equal(ocServer.type, 'local');
  assert.equal(ocServer.command[0], 'node');
  assert.equal(ocServer.command[1], `${ocRuntimeDir.replace(/\\/g, '/')}/scripts/mcp.mjs`);
  assert.equal(ocServer.environment.MULTI_AGENT_BRIDGE_CLIENT, 'opencode');
  assert.equal(ocServer.environment.MULTI_AGENT_BRIDGE_INSTALL_ROOT, ocRuntimeDir);
  assert.equal(ocServer.codemode, false);
  assert.equal(ocServer.protocol, 'legacy');
  assert.equal(fs.existsSync(path.join(ocConfigDir, 'skills', 'bridge', 'SKILL.md')), true);

  assert.equal(
    probeInitialize(process.execPath, ocServer.command.slice(1), { cwd: directory, env: { ...env, ...ocServer.environment } }),
    built.version,
  );
});

test('OpenCode and Antigravity launchers preserve literal POSIX backslashes', () => {
  const installRoot = '/opt/agent\\bridge';
  const mcpScriptPath = installRoot + '/scripts/mcp.mjs';
  assert.deepEqual(opencodeMcpServerEntry({ mcpScriptPath }).command, ['node', mcpScriptPath]);
  assert.deepEqual(antigravitySidecarConfig({ installRoot }).args, [installRoot + '/scripts/antigravity-host.mjs']);
});

test('opencodeMcpServerEntry accepts POSIX/Windows local absolute paths and rejects UNC or Windows drive-relative paths', () => {
  assert.deepEqual(
    opencodeMcpServerEntry({ mcpScriptPath: '/opt/bridge/scripts/mcp.mjs' }).command,
    ['node', '/opt/bridge/scripts/mcp.mjs'],
  );
  assert.deepEqual(
    opencodeMcpServerEntry({ mcpScriptPath: 'C:\\Bridge\\scripts\\mcp.mjs' }).command,
    ['node', 'C:/Bridge/scripts/mcp.mjs'],
  );
  for (const invalid of [
    '\\\\attacker\\share\\mcp.mjs',
    '//attacker/share/mcp.mjs',
    '\\foo\\mcp.mjs',
    'C:foo\\mcp.mjs',
    'scripts/mcp.mjs',
  ]) {
    assert.throws(() => opencodeMcpServerEntry({ mcpScriptPath: invalid }), /local absolute/, `must reject ${invalid}`);
  }
});

test('R5 P2-1: checkManifests, antigravityPluginFiles, and opencodeMcpServerEntry validate pinned MULTI_AGENT_BRIDGE_LOG', t => {
  const { source } = copySource(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'plugin.json'), 'utf8'));
  const baseMcp = JSON.parse(fs.readFileSync(path.join(source, 'mcp.json'), 'utf8'));
  const mcpPath = path.join(source, 'mcp.json');

  for (const valid of ['off', 'error', 'warn', 'info', 'debug', 'info,stderr', 'DEBUG,STDERR']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_LOG: valid };
    fs.writeFileSync(mcpPath, json(mcp));
    const checked = checkManifests(source, { checkNative: false, allowConfiguredSource: true });
    assert.equal(checked.mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, valid);
    const agFiles = antigravityPluginFiles(manifest, baseMcp, { envOverrides: { MULTI_AGENT_BRIDGE_LOG: valid } });
    assert.equal(agFiles['mcp_config.json'].mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, valid);
    const ocEntry = opencodeMcpServerEntry({
      mcpScriptPath: '/opt/bridge/scripts/mcp.mjs',
      env: { MULTI_AGENT_BRIDGE_LOG: valid },
    });
    assert.equal(ocEntry.environment.MULTI_AGENT_BRIDGE_LOG, valid);
  }

  for (const invalid of ['', '   ', 'verbose', 'debug,stdout', 'debug, stderr', ' debug ', 'info,stderr,extra', '${MULTI_AGENT_BRIDGE_LOG}', 'debug\n']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_LOG: invalid };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.throws(
      () => checkManifests(source, { checkNative: false, allowConfiguredSource: true }),
      /Invalid local MCP environment/,
      `checkManifests must reject ${JSON.stringify(invalid)}`,
    );
    assert.throws(
      () => antigravityPluginFiles(manifest, baseMcp, { envOverrides: { MULTI_AGENT_BRIDGE_LOG: invalid } }),
      /Invalid Antigravity MCP environment overrides/,
      `antigravityPluginFiles must reject ${JSON.stringify(invalid)}`,
    );
    assert.throws(
      () => opencodeMcpServerEntry({
        mcpScriptPath: '/opt/bridge/scripts/mcp.mjs',
        env: { MULTI_AGENT_BRIDGE_LOG: invalid },
      }),
      /Invalid OpenCode MCP environment/,
      `opencodeMcpServerEntry must reject ${JSON.stringify(invalid)}`,
    );
  }
});

test('R7 Item 2: pinned env validation enforces local paths, SSH alias, client allowlist, non-whitespace username, antigravity stateDir, and omits MULTI_AGENT_BRIDGE_CLIENT from compatibilityFiles', t => {
  const { source } = copySource(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'plugin.json'), 'utf8'));
  const mcpPath = path.join(source, 'mcp.json');
  const baseMcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));

  // 1. antigravityPluginFiles enforces isLocalLaunchPath(stateDir).
  assert.equal(
    antigravityPluginFiles(manifest, baseMcp, { stateDir: '/tmp/bridge-state' })['mcp_config.json'].mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR,
    '/tmp/bridge-state',
  );
  assert.equal(
    antigravityPluginFiles(manifest, baseMcp, { stateDir: 'C:\\Bridge\\state' })['mcp_config.json'].mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR,
    'C:\\Bridge\\state',
  );
  for (const badStateDir of ['', '   ', './relative-state', '\\\\attacker\\share\\state', '//attacker/share/state', '\\rooted', 'C:relative', '/tmp/${HOME}', '/tmp/bad\nstate', '/tmp/bad\0state']) {
    assert.throws(
      () => antigravityPluginFiles(manifest, baseMcp, { stateDir: badStateDir }),
      /Invalid Antigravity stateDir override/,
      `stateDir must reject ${JSON.stringify(badStateDir)}`,
    );
  }

  const assertRejectedPinnedEnv = (env, label) => {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = env;
    fs.writeFileSync(mcpPath, json(mcp));
    assert.throws(
      () => checkManifests(source, { checkNative: false, allowConfiguredSource: true }),
      /Invalid local MCP environment/,
      `checkManifests must reject ${label}`,
    );
    assert.throws(
      () => antigravityPluginFiles(manifest, baseMcp, { envOverrides: env }),
      /Invalid Antigravity MCP environment overrides/,
      `antigravityPluginFiles must reject ${label}`,
    );
    assert.throws(
      () => opencodeMcpServerEntry({ mcpScriptPath: '/opt/bridge/scripts/mcp.mjs', env }),
      /Invalid OpenCode MCP environment/,
      `opencodeMcpServerEntry must reject ${label}`,
    );
  };

  // 2. Non-empty MULTI_AGENT_BRIDGE_SSH_HOST validated via validateSshHostAlias.
  for (const badAlias of ['-oProxyCommand=bad', 'host;whoami', 'user@host', '   ', 'host name']) {
    assertRejectedPinnedEnv({ MULTI_AGENT_BRIDGE_SSH_HOST: badAlias }, `SSH alias ${JSON.stringify(badAlias)}`);
  }
  for (const okAlias of ['', 'codex-box_1.local']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_SSH_HOST: okAlias };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.equal(checkManifests(source, { checkNative: false, allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_SSH_HOST, okAlias);
  }

  // 3. MULTI_AGENT_BRIDGE_INSTALL_ROOT always validated via isLocalLaunchPath.
  for (const badRoot of ['', '   ', './stage', '\\\\server\\share\\stage', '//server/share/stage', 'C:rel', '\\rooted']) {
    assertRejectedPinnedEnv({ MULTI_AGENT_BRIDGE_INSTALL_ROOT: badRoot }, `INSTALL_ROOT ${JSON.stringify(badRoot)}`);
  }
  for (const okRoot of ['/opt/bridge', 'C:\\Bridge\\stage']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_INSTALL_ROOT: okRoot };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.equal(checkManifests(source, { checkNative: false, allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_INSTALL_ROOT, okRoot);
  }

  // 4. All non-empty path pins validated via isLocalLaunchPath.
  for (const key of [
    'MULTI_AGENT_BRIDGE_STATE_DIR',
    'MULTI_AGENT_BRIDGE_CODEX_BIN',
    'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
    'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
    'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'MULTI_AGENT_BRIDGE_REGISTRY_DIR',
  ]) {
    for (const badPath of ['   ', './rel', '\\\\unc\\share\\x', '//unc/share/x', 'D:rel', '\\rooted']) {
      assertRejectedPinnedEnv({ [key]: badPath }, `${key}=${JSON.stringify(badPath)}`);
    }
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { [key]: '/opt/local/path' };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.equal(checkManifests(source, { checkNative: false, allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env[key], '/opt/local/path');
  }

  // 5. MULTI_AGENT_BRIDGE_CLIENT restricted strictly to 'antigravity' | 'opencode'.
  for (const badClient of ['', 'claude', 'codex', 'Antigravity', 'opencode ']) {
    assertRejectedPinnedEnv({ MULTI_AGENT_BRIDGE_CLIENT: badClient }, `CLIENT=${JSON.stringify(badClient)}`);
  }
  for (const okClient of ['antigravity', 'opencode']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_CLIENT: okClient };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.equal(checkManifests(source, { checkNative: false, allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_CLIENT, okClient);
  }

  // 6. Whitespace-only non-empty MULTI_AGENT_BRIDGE_OPENCODE_USERNAME rejected.
  for (const badUser of ['   ', '\t', 'user:pass']) {
    assertRejectedPinnedEnv({ MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: badUser }, `OPENCODE_USERNAME=${JSON.stringify(badUser)}`);
  }
  for (const okUser of ['', 'opencode']) {
    const mcp = structuredClone(baseMcp);
    mcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: okUser };
    fs.writeFileSync(mcpPath, json(mcp));
    assert.equal(checkManifests(source, { checkNative: false, allowConfiguredSource: true }).mcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_OPENCODE_USERNAME, okUser);
  }

  // 7. compatibilityFiles omits MULTI_AGENT_BRIDGE_CLIENT when projecting portable.env.
  const onlyClientMcp = structuredClone(baseMcp);
  onlyClientMcp.mcpServers[PLUGIN_NAME].env = { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' };
  const onlyClientCompat = compatibilityFiles(manifest, onlyClientMcp);
  assert.equal(onlyClientCompat['.codex-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env, undefined);
  assert.equal(Object.hasOwn(onlyClientCompat['.claude-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env, 'MULTI_AGENT_BRIDGE_CLIENT'), false);

  const mixedMcp = structuredClone(baseMcp);
  mixedMcp.mcpServers[PLUGIN_NAME].env = {
    MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
    MULTI_AGENT_BRIDGE_STATE_DIR: '/opt/bridge/state',
  };
  const mixedCompat = compatibilityFiles(manifest, mixedMcp);
  assert.deepEqual(mixedCompat['.codex-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env, {
    MULTI_AGENT_BRIDGE_STATE_DIR: '/opt/bridge/state',
  });
  assert.equal(Object.hasOwn(mixedCompat['.claude-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env, 'MULTI_AGENT_BRIDGE_CLIENT'), false);
  assert.equal(mixedCompat['.claude-plugin/plugin.json'].mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_STATE_DIR, '/opt/bridge/state');
});

test('R7 Item 3: canonical and adapter manifest reads reject leading UTF-8 BOM and invalid UTF-8 bytes', t => {
  const { source } = copySource(t);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  for (const relative of ['plugin.json', 'mcp.json', '.claude-plugin/plugin.json']) {
    const file = path.join(source, relative);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.concat([bom, original]));
    assert.throws(() => checkManifests(source), /UTF-8 BOM/, `must reject UTF-8 BOM in ${relative}`);
    if (relative !== '.claude-plugin/plugin.json') {
      assert.throws(() => syncManifests(source), /UTF-8 BOM/, `syncManifests must reject UTF-8 BOM in ${relative}`);
    }
    fs.writeFileSync(file, original);
  }
  for (const relative of ['plugin.json', 'mcp.json']) {
    const file = path.join(source, relative);
    const original = fs.readFileSync(file);
    // Invalid UTF-8 continuation sequence inside a JSON string would otherwise be silently turned into U+FFFD.
    const corrupted = Buffer.concat([original.subarray(0, 1), Buffer.from([0xc3, 0x28]), original.subarray(1)]);
    fs.writeFileSync(file, corrupted);
    assert.throws(() => checkManifests(source), /Invalid UTF-8/, `must reject invalid UTF-8 in ${relative}`);
    assert.throws(() => syncManifests(source), /Invalid UTF-8/, `syncManifests must reject invalid UTF-8 in ${relative}`);
    fs.writeFileSync(file, original);
  }
});

test('R7 Item 4: syncManifests pre-validates compatibility/native before writing root adapters and creates missing adapter dirs', t => {
  // 1. Unexpected extra file in compatibility/native/ fails BEFORE modifying root adapters or package.json.
  {
    const { source } = copySource(t);
    const manifestPath = path.join(source, 'plugin.json');
    const codexPath = path.join(source, '.codex-plugin/plugin.json');
    const claudePath = path.join(source, '.claude-plugin/plugin.json');
    const pkgPath = path.join(source, 'package.json');
    const beforeCodex = fs.readFileSync(codexPath, 'utf8');
    const beforeClaude = fs.readFileSync(claudePath, 'utf8');
    const beforePkg = fs.readFileSync(pkgPath, 'utf8');

    const bumped = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    bumped.version = '9.9.9';
    fs.writeFileSync(manifestPath, json(bumped));
    fs.writeFileSync(path.join(source, 'compatibility/native/unexpected-extra.txt'), 'keep');

    assert.throws(() => syncManifests(source), /unexpected generated native files/);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), beforeCodex, '.codex-plugin/plugin.json must not be modified on native preflight failure');
    assert.equal(fs.readFileSync(claudePath, 'utf8'), beforeClaude, '.claude-plugin/plugin.json must not be modified on native preflight failure');
    assert.equal(fs.readFileSync(pkgPath, 'utf8'), beforePkg, 'package.json must not be modified on native preflight failure');
  }

  // 2. Hard-linked target inside compatibility/native/ fails BEFORE modifying root adapters or package.json.
  {
    const { directory, source } = copySource(t);
    const manifestPath = path.join(source, 'plugin.json');
    const codexPath = path.join(source, '.codex-plugin/plugin.json');
    const claudePath = path.join(source, '.claude-plugin/plugin.json');
    const pkgPath = path.join(source, 'package.json');
    const beforeCodex = fs.readFileSync(codexPath, 'utf8');
    const beforeClaude = fs.readFileSync(claudePath, 'utf8');
    const beforePkg = fs.readFileSync(pkgPath, 'utf8');

    const bumped = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    bumped.version = '9.9.8';
    fs.writeFileSync(manifestPath, json(bumped));
    const unrelated = path.join(directory, 'unrelated-native-link');
    fs.writeFileSync(unrelated, 'preserve');
    const nativeReadme = path.join(source, 'compatibility/native/README.md');
    fs.unlinkSync(nativeReadme);
    fs.linkSync(unrelated, nativeReadme);

    assert.throws(() => syncManifests(source), /linked/);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), beforeCodex);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), beforeClaude);
    assert.equal(fs.readFileSync(pkgPath, 'utf8'), beforePkg);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'preserve');
  }

  // 3. Missing root adapter directories (.codex-plugin/ and .claude-plugin/) are created automatically by syncManifests.
  {
    const { source } = copySource(t);
    fs.rmSync(path.join(source, '.codex-plugin'), { recursive: true, force: true });
    fs.rmSync(path.join(source, '.claude-plugin'), { recursive: true, force: true });
    assert.equal(fs.existsSync(path.join(source, '.codex-plugin')), false);
    assert.equal(fs.existsSync(path.join(source, '.claude-plugin')), false);

    const synced = syncManifests(source);
    assert.equal(fs.existsSync(path.join(source, '.codex-plugin/plugin.json')), true);
    assert.equal(fs.existsSync(path.join(source, '.claude-plugin/plugin.json')), true);
    assert.equal(synced.manifest.name, PLUGIN_NAME);
  }
});

test('R9 C10 P2-3: syncManifests writes atomically via sibling .tmp- files, retries Windows sharing locks, and rechecks assertGeneratedTarget on retry', t => {
  // 1. Atomic write via sibling .tmp- with flag 'wx' + renameSync; transient Windows EBUSY retries and leaves no .tmp- siblings.
  {
    const { source } = copySource(t);
    const manifestPath = path.join(source, 'plugin.json');
    const bumped = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    bumped.version = '9.9.1';
    fs.writeFileSync(manifestPath, json(bumped));

    const pkgPath = path.join(source, 'package.json');
    const nativePkgPath = path.join(source, 'compatibility/native/package.json');
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const directWrites = [];
    const tmpFlags = [];
    let renameFaults = 0;

    t.mock.method(fs, 'writeFileSync', (file, data, opts) => {
      const target = path.resolve(String(file));
      if (target === path.resolve(pkgPath) || target === path.resolve(nativePkgPath)) {
        directWrites.push(target);
      }
      if (String(file).includes('.tmp-')) {
        tmpFlags.push(opts?.flag);
      }
      return origWrite(file, data, opts);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (process.platform === 'win32' && renameFaults === 0 && path.resolve(String(to)) === path.resolve(pkgPath)) {
        renameFaults++;
        throw Object.assign(new Error('transient package.json rename EBUSY'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    });

    const synced = syncManifests(source);
    assert.equal(synced.manifest.version, '9.9.1');
    assert.deepEqual(directWrites, [], 'syncManifests must not overwrite targets directly via writeFileSync');
    assert.ok(tmpFlags.length >= 3 && tmpFlags.every(flag => flag === 'wx'), 'atomic staging must use flag wx');
    if (process.platform === 'win32') assert.equal(renameFaults, 1);
    assert.equal(fs.readdirSync(source).some(name => name.includes('.tmp-')), false, 'no .tmp- files may remain in source');
    assert.equal(fs.readdirSync(path.join(source, 'compatibility/native')).some(name => name.includes('.tmp-')), false);
  }

  // 2. If target is replaced with a hard link right before renameSync (or during a retry), writeAtomicWithRetry refuses and cleans up .tmp-.
  {
    const { directory, source } = copySource(t);
    const unrelated = path.join(directory, 'unrelated-atomic-target');
    fs.writeFileSync(unrelated, 'do-not-overwrite');
    const pkgPath = path.join(source, 'package.json');
    const origWrite = fs.writeFileSync;
    let swapped = false;

    t.mock.method(fs, 'writeFileSync', (file, data, opts) => {
      const result = origWrite(file, data, opts);
      if (!swapped && path.basename(String(file)).startsWith('package.json.tmp-')) {
        swapped = true;
        fs.unlinkSync(pkgPath);
        fs.linkSync(unrelated, pkgPath);
      }
      return result;
    });

    assert.throws(() => syncManifests(source), /linked/);
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'do-not-overwrite');
    assert.equal(fs.readdirSync(source).some(name => name.includes('.tmp-')), false, 'failed atomic write must unlink sibling .tmp- file');
  }
});

test('R9 C10 P2-2: buildPackages checks lstatSync(temp).isSymbolicLink() before realpathSync(temp) and does not mask build error on cleanup EBUSY', t => {
  // 1. Swapped symlink at .package-* throws Unsafe package cleanup target BEFORE realpathSync(temp) is called.
  {
    const { directory, source } = copySource(t);
    const outputDir = path.join(directory, 'output');
    const origLstat = fs.lstatSync;
    const origRealpath = fs.realpathSync;
    const realpathTargets = [];
    let sawTempLstat = false;

    t.mock.method(fs, 'lstatSync', (file, opts) => {
      const res = origLstat(file, opts);
      if (res && path.basename(String(file)).startsWith('.package-') && path.resolve(path.dirname(String(file))) === path.resolve(outputDir)) {
        sawTempLstat = true;
        return new Proxy(res, {
          get(obj, prop) {
            if (prop === 'isSymbolicLink') return () => true;
            const val = obj[prop];
            return typeof val === 'function' ? val.bind(obj) : val;
          },
        });
      }
      return res;
    });
    t.mock.method(fs, 'realpathSync', (file, opts) => {
      realpathTargets.push(String(file));
      return origRealpath(file, opts);
    });

    assert.throws(() => buildPackages({ sourceRoot: source, outputDir }), /Unsafe package cleanup target/);
    assert.equal(sawTempLstat, true);
    assert.equal(
      realpathTargets.some(target => path.basename(target).startsWith('.package-')),
      false,
      'realpathSync must not be called on a symbolic link temp cleanup target',
    );
  }

  // 2. Cleanup rmSync EBUSY after a build failure does not mask the original build error.
  {
    const { directory, source } = copySource(t);
    const outputDir = path.join(directory, 'output-fail');
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    let rmThrew = false;

    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(String(to)) === 'SHA256SUMS') {
        throw Object.assign(new Error('original package publish EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    });
    t.mock.method(fs, 'rmSync', (target, opts) => {
      if (path.basename(String(target)).startsWith('.package-')) {
        rmThrew = true;
        throw Object.assign(new Error('cleanup EBUSY must not mask build error'), { code: 'EBUSY' });
      }
      return origRm(target, opts);
    });

    assert.throws(
      () => buildPackages({ sourceRoot: source, outputDir }),
      err => err?.code === 'EIO' && err.message === 'original package publish EIO',
    );
    assert.equal(rmThrew, true);
  }
});

test('R9 C10 P1-4 & P2-5: CI integration jobs serialize with --test-concurrency=1 and scripts/test.mjs tolerates temp home cleanup EBUSY with higher retries', t => {
  // 1. Verify .github/workflows/test.yml runs both multi-process integration jobs with --test-concurrency=1.
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8');
  assert.match(workflow, /node --test --test-concurrency=1 test\/integration\/opencode-bridge\.mjs test\/integration\/antigravity-bridge\.mjs test\/integration\/real-world-scenarios\.mjs/);
  assert.match(workflow, /node --test --test-concurrency=1 test\/integration\/claude-inbox\.mjs test\/integration\/claude-mod-queue\.mjs/);

  // 2. Execute scripts/test.mjs in a tiny isolated fixture where fs.rmSync throws EBUSY on the temp home:
  //    must pass { maxRetries: 15, retryDelay: 200 }, log a warning to stderr, and keep exit code 0.
  const dir = fixture(t);
  const miniRoot = path.join(dir, 'mini-repo');
  const tmpBase = path.join(dir, 'tmp');
  fs.mkdirSync(path.join(miniRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(miniRoot, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(miniRoot, 'test'), { recursive: true });
  fs.mkdirSync(tmpBase, { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/test.mjs'), path.join(miniRoot, 'scripts/test.mjs'));
  fs.copyFileSync(path.join(root, 'lib/node-debug.mjs'), path.join(miniRoot, 'lib/node-debug.mjs'));
  fs.copyFileSync(path.join(root, 'test/fixture-env.mjs'), path.join(miniRoot, 'test/fixture-env.mjs'));
  fs.writeFileSync(path.join(miniRoot, 'test/smoke.test.mjs'), "import test from 'node:test';\ntest('smoke', () => {});\n");

  const recordPath = path.join(dir, 'rm-record.json');
  const hookPath = path.join(dir, 'rm-hook.mjs');
  fs.writeFileSync(hookPath, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const origRm = fs.rmSync;',
    'fs.rmSync = (target, opts) => {',
    "  if (path.basename(String(target)).startsWith('multi-agent-bridge-tests-')) {",
    `    fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ target: String(target), opts }));`,
    "    throw Object.assign(new Error('simulated temp home lock'), { code: 'EBUSY' });",
    '  }',
    '  return origRm(target, opts);',
    '};',
  ].join('\n'));

  const env = { ...isolatedEnv(dir), TMPDIR: tmpBase, TEMP: tmpBase, TMP: tmpBase };
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(hookPath).href, path.join(miniRoot, 'scripts/test.mjs')], {
    cwd: miniRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, `scripts/test.mjs must keep exit code 0 when temp cleanup fails; stderr=${result.stderr}`);
  assert.match(result.stderr, /Warning: could not remove temporary test home.*EBUSY/);
  const recorded = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(recorded.opts?.maxRetries, 15);
  assert.equal(recorded.opts?.retryDelay, 200);
});

test('R10 C10 P2-1: writeAtomicWithRetry retries transient Windows sharing locks on finally temporary unlink without masking original error', t => {
  // 1. Failed renameSync triggers finally unlink retry on transient Windows EBUSY, leaving zero .tmp-* files behind.
  {
    const { source } = copySource(t);
    const nativePkgPath = path.join(source, 'compatibility/native/package.json');
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    let unlinkAttempts = 0;

    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.resolve(String(to)) === path.resolve(nativePkgPath)) {
        throw Object.assign(new Error('simulated rename EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    });
    t.mock.method(fs, 'unlinkSync', file => {
      if (path.basename(String(file)).startsWith('package.json.tmp-') && path.resolve(path.dirname(String(file))) === path.resolve(path.dirname(nativePkgPath))) {
        unlinkAttempts++;
        if (process.platform === 'win32' && unlinkAttempts <= 2) {
          throw Object.assign(new Error('transient AV lock on .tmp-'), { code: 'EBUSY' });
        }
      }
      return origUnlink(file);
    });

    assert.throws(() => syncManifests(source), err => err?.code === 'EIO' && err.message === 'simulated rename EIO');
    if (process.platform === 'win32') assert.equal(unlinkAttempts, 3, 'finally unlink must retry transient Windows sharing locks');
    else assert.equal(unlinkAttempts, 1);
    assert.equal(
      fs.readdirSync(path.dirname(nativePkgPath)).some(name => name.includes('.tmp-')),
      false,
      'no .tmp- file may remain stranded inside compatibility/native',
    );
  }

  // 2. Persistent unlink EBUSY in finally must NOT mask the original write/rename error.
  {
    const { source } = copySource(t);
    const pkgPath = path.join(source, 'package.json');
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    let persisted = false;

    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.resolve(String(to)) === path.resolve(pkgPath)) {
        throw Object.assign(new Error('original publish EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    });
    t.mock.method(fs, 'unlinkSync', file => {
      if (path.basename(String(file)).startsWith('package.json.tmp-')) {
        persisted = true;
        throw Object.assign(new Error('persistent cleanup EBUSY'), { code: 'EBUSY' });
      }
      return origUnlink(file);
    });

    assert.throws(() => syncManifests(source), err => err?.code === 'EIO' && err.message === 'original publish EIO');
    assert.equal(persisted, true);
  }
});
