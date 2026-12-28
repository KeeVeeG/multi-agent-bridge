import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule, normalizeWindowsDevicePath, releaseOwnCwd } from '../lib/entry-point.mjs';
import { antigravityOverviewReadme, antigravityStageKind, main, PLUGIN_NAME, prepareInstallation, regularFilesEqual } from '../scripts/install.mjs';
import { antigravityPluginFiles, antigravitySidecarConfig } from '../scripts/manifests.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(repoRoot, 'work');

function installerFixture(t) {
  fs.mkdirSync(workDir, { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(workDir, 'ag-installer-'));
  t.after(() => {
    const resolved = fs.realpathSync(homeDir);
    const relative = path.relative(fs.realpathSync(workDir), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('ag-installer-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });
  return { homeDir };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function probeMcpStartup(command, args, { cwd, env }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return await new Promise((resolve, reject) => {
    let buffer = '';
    let initialize = null;
    let tools = null;
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`Staged MCP startup timed out`)), 15_000);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
      } else {
        resolve({ initialize, tools });
      }
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.once('spawn', () => send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'antigravity', version: '1.0.0' } },
    }));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { finish(new Error('Staged MCP stdout was not valid JSON.')); return; }
        if (msg.error) { finish(new Error(`Staged MCP protocol error: ${JSON.stringify(msg.error)}`)); return; }
        if (msg.id === 1) {
          initialize = msg.result;
          send({ method: 'notifications/initialized', params: {} });
          send({ id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          tools = msg.result?.tools;
          child.stdin.end();
        }
      }
    });
    child.once('close', code => {
      if (code !== 0) finish(new Error(`Staged MCP exited with ${code}`));
      else if (!initialize || !Array.isArray(tools)) finish(new Error(`Staged MCP exited without tools/list`));
      else finish();
    });
  });
}

function runHookProcess(scriptPath, stdinPayload, { cwd, env, args = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Hook process timed out`));
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    child.stdin.end(stdinPayload);
  });
}

test('antigravityPluginFiles and antigravitySidecarConfig produce exact Antigravity manifest schemas', () => {
  const manifest = readJson(path.join(repoRoot, 'plugin.json'));
  const mcp = readJson(path.join(repoRoot, 'mcp.json'));
  const files = antigravityPluginFiles(manifest, mcp, {
    stateDir: '/tmp/bridge-state',
    installRoot: '/Users/alice/.gemini/config/plugins/multi-agent-bridge',
  });

  // Strict 8-field plugin.json (no $schema, extensions, keywords, license)
  const agPlugin = files['plugin.json'];
  assert.deepEqual(
    Object.keys(agPlugin).sort(),
    ['author', 'description', 'displayName', 'homepage', 'logo', 'name', 'repository', 'version'],
  );
  assert.equal(agPlugin.name, PLUGIN_NAME);
  assert.equal(agPlugin.displayName, 'Multi-Agent Bridge');
  assert.equal(agPlugin.version, manifest.version);
  assert.equal(agPlugin.logo, 'assets/bridge.svg');
  assert.equal(Object.hasOwn(agPlugin, '$schema'), false);
  assert.equal(Object.hasOwn(agPlugin, 'extensions'), false);
  assert.equal(Object.hasOwn(agPlugin, 'keywords'), false);
  assert.equal(Object.hasOwn(agPlugin, 'license'), false);

  // mcp_config.json uses ${PLUGIN_ROOT} and sets MULTI_AGENT_BRIDGE_CLIENT: 'antigravity'
  const mcpConfig = files['mcp_config.json'];
  const server = mcpConfig.mcpServers[PLUGIN_NAME];
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/scripts/mcp.mjs']);
  assert.equal(server.env.MULTI_AGENT_BRIDGE_CLIENT, 'antigravity');
  assert.equal(server.env.MULTI_AGENT_BRIDGE_STATE_DIR, '/tmp/bridge-state');
  assert.equal(server.env.MULTI_AGENT_BRIDGE_INSTALL_ROOT, '/Users/alice/.gemini/config/plugins/multi-agent-bridge');

  // Root hooks.json declares SessionStart, PreInvocation, and PreToolUse (call_mcp_tool) command hooks
  const hooks = files['hooks.json']['multi-agent-bridge-caller'];
  assert.ok(Array.isArray(hooks.SessionStart) && hooks.SessionStart.length === 1);
  assert.ok(Array.isArray(hooks.PreInvocation) && hooks.PreInvocation.length === 1);
  assert.ok(Array.isArray(hooks.PreToolUse) && hooks.PreToolUse.length === 1);
  assert.equal(hooks.SessionStart[0].type, 'command');
  assert.equal(hooks.SessionStart[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(hooks.PreInvocation[0].type, 'command');
  assert.equal(hooks.PreInvocation[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(hooks.PreToolUse[0].matcher, 'call_mcp_tool');
  assert.deepEqual(hooks.PreToolUse[0].hooks, [
    { type: 'command', command: 'node ./hooks/antigravity-caller.mjs --event=PreToolUse', timeout: 10 },
  ]);

  // Sidecar config converts Windows backslashes to POSIX forward slashes
  const winSidecar = antigravitySidecarConfig({
    installRoot: 'C:\\Users\\Alice\\.gemini\\config\\plugins\\multi-agent-bridge\\',
  });
  assert.equal(winSidecar.command, 'node');
  assert.deepEqual(winSidecar.args, ['C:/Users/Alice/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs']);
  assert.equal(winSidecar.restart_policy, 'on-failure');
  assert.equal(winSidecar.display_name, 'Multi-Agent Bridge Host');
  assert.equal(winSidecar.args[0].includes('\\'), false);

  const macSidecar = antigravitySidecarConfig({
    installRoot: '/Users/alice/.gemini/config/plugins/multi-agent-bridge/',
  });
  assert.deepEqual(macSidecar.args, ['/Users/alice/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs']);

  assert.throws(() => antigravitySidecarConfig({ installRoot: 'relative/path' }), /absolute/);
});

test('install.mjs --antigravity installs plugin & sidecar without touching config.json/user_config.json, starts staged MCP, and hooks resolve pinned stateDir', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  fs.mkdirSync(agConfigDir, { recursive: true });

  // Pre-seed user_config.json sentinel and leave config.json absent.
  const userConfigPath = path.join(agConfigDir, 'user_config.json');
  const configPath = path.join(agConfigDir, 'config.json');
  const sentinel = JSON.stringify({ theme: 'dark', untouched: true }, null, 2) + '\n';
  fs.writeFileSync(userConfigPath, sentinel);

  const pinnedStateDir = path.join(homeDir, 'custom-shared-state');
  const prepared = await main(['--antigravity'], {
    homeDir,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir },
    log() {},
    execute() { assert.fail('--antigravity must not invoke claude or codex CLIs'); },
  });

  const pluginDir = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
  const sidecarPath = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
  assert.equal(prepared.antigravity, true);
  assert.equal(prepared.codex, false);
  assert.equal(prepared.claude, false);
  assert.equal(prepared.antigravityDestination, pluginDir);
  assert.equal(prepared.antigravitySidecarPath, sidecarPath);

  // Required plugin files exist
  for (const rel of [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'hooks/antigravity-caller.mjs',
    'lib/diagnostics.mjs',
    'scripts/antigravity-host.mjs',
    'scripts/diagnostics.mjs',
    'scripts/mcp.mjs',
    'config/mcp-source.json',
    'assets/bridge.svg',
  ]) {
    assert.equal(fs.existsSync(path.join(pluginDir, rel)), true, `missing staged file ${rel}`);
  }

  // config.json still absent, user_config.json byte-for-byte untouched
  assert.equal(fs.existsSync(configPath), false, 'config.json must never be created');
  assert.equal(fs.readFileSync(userConfigPath, 'utf8'), sentinel, 'user_config.json must never be modified');

  // Sidecar points to staged scripts/antigravity-host.mjs with POSIX separators
  const sidecar = readJson(sidecarPath);
  assert.equal(sidecar.command, 'node');
  assert.equal(sidecar.args[0], `${pluginDir.replace(/\\/g, '/')}/scripts/antigravity-host.mjs`);
  assert.equal(fs.existsSync(sidecar.args[0]), true);

  // Staged scripts/mcp.mjs starts cleanly and answers initialize + tools/list
  const mcpConfig = readJson(path.join(pluginDir, 'mcp_config.json'));
  const serverDef = mcpConfig.mcpServers[PLUGIN_NAME];
  const resolvedArgs = serverDef.args.map(arg => arg.replace('${PLUGIN_ROOT}', pluginDir));
  const startup = await probeMcpStartup(process.execPath, resolvedArgs, {
    cwd: pluginDir,
    env: {
      ...serverDef.env,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    },
  });
  const expectedVersion = readJson(path.join(repoRoot, 'package.json')).version;
  assert.equal(startup.initialize.serverInfo.name, PLUGIN_NAME);
  assert.equal(startup.initialize.serverInfo.version, expectedVersion);
  const toolNames = startup.tools.map(tool => tool.name);
  assert.ok(toolNames.includes('list_conversations'));
  assert.ok(toolNames.includes('send'));
  assert.ok(toolNames.includes('list_deliveries'));
  assert.ok(toolNames.includes('bridge_doctor'));
  assert.equal(toolNames.includes('send_to_claude'), false);
  assert.equal(toolNames.includes('send_to_codex'), false);

  // Staged README.md strips shields.io / GitHub CI badges for a clean Antigravity Overview tab, while repo README.md keeps them.
  const repoReadme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const stagedReadme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.match(repoReadme, /img\.shields\.io/);
  assert.match(repoReadme, /actions\/workflows\/test\.yml\/badge\.svg/);
  assert.doesNotMatch(stagedReadme, /img\.shields\.io/);
  assert.doesNotMatch(stagedReadme, /actions\/workflows\/test\.yml\/badge\.svg/);
  assert.match(stagedReadme, /^# Multi-Agent Bridge\r?\n\r?\nTwo-way asynchronous MCP bridge/);
  assert.equal(
    antigravityOverviewReadme('# Title\r\n\r\n![Badge](https://img.shields.io/badge/a-b)\r\n\r\nBody\r\n'),
    '# Title\r\n\r\nBody\r\n',
  );
  assert.equal(
    antigravityOverviewReadme('# Title\n\n[![CI](https://example.com/actions/workflows/test.yml/badge.svg)](x)\n\nBody\n'),
    '# Title\n\nBody\n',
  );

  // Staged hooks/antigravity-caller.mjs resolves pinned MULTI_AGENT_BRIDGE_STATE_DIR from config/mcp-source.json when env var is unset
  const decoyHome = path.join(homeDir, 'decoy-home');
  fs.mkdirSync(decoyHome, { recursive: true });
  const hookEnv = {
    HOME: decoyHome,
    USERPROFILE: decoyHome,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
  const hookResult = await runHookProcess(
    path.join(pluginDir, 'hooks', 'antigravity-caller.mjs'),
    JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'ag-pinned-state-conv' }),
    { cwd: pluginDir, env: hookEnv },
  );
  assert.equal(hookResult.code, 0);
  assert.equal(hookResult.stdout, '{}\n');

  // PreToolUse with --event=PreToolUse MUST emit empty stdout "" (never `{}\n`) while recording caller state.
  const ptuHookResult = await runHookProcess(
    path.join(pluginDir, 'hooks', 'antigravity-caller.mjs'),
    JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-pinned-state-conv',
      toolCall: {
        id: 'call_pinned_ptu',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} },
      },
    }),
    { cwd: pluginDir, env: hookEnv, args: ['--event=PreToolUse'] },
  );
  assert.equal(ptuHookResult.code, 0);
  assert.equal(ptuHookResult.stdout, '');

  const callersDir = path.join(pinnedStateDir, 'antigravity-callers');
  assert.equal(fs.existsSync(callersDir), true, 'hook must write callers store into pinned stateDir');
  assert.equal(fs.existsSync(path.join(pinnedStateDir, 'state.lock')), false, 'hook must stay lock-free without creating state.lock');
  const entries = fs.readdirSync(callersDir)
    .filter(name => name.endsWith('.json'))
    .map(name => readJson(path.join(callersDir, name)));
  assert.equal(entries.some(entry => entry.conversationId === 'ag-pinned-state-conv' && entry.event === 'PreInvocation'), true);
  assert.equal(entries.some(entry => entry.conversationId === 'ag-pinned-state-conv' && entry.event === 'PreToolUse'), true);
});

test('install.mjs --all skips Antigravity when ~/.gemini/config is absent and includes it when present', async t => {
  // Case 1: ~/.gemini/config absent -> Antigravity skipped
  {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.antigravity, false);
    assert.equal(prepared.antigravityDestination, null);
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);
  }

  // Case 2: ~/.gemini/config exists -> Antigravity automatically included
  {
    const { homeDir } = installerFixture(t);
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.antigravity, true);
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'plugin.json')), true);
    assert.equal(fs.existsSync(prepared.antigravitySidecarPath), true);
  }
});

test('Antigravity upgrade/re-install is idempotent and failure rolls back both plugin and sidecar cleanly', async t => {
  // 1. Fresh --all install fails during Claude CLI step -> rolls back Antigravity plugin AND sidecar completely
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });
    const pluginDir = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
    const sidecarPath = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude install failure');
          return '[]';
        },
      }),
      /claude plugin install failed/,
    );
    assert.equal(fs.existsSync(pluginDir), false, 'fresh Antigravity plugin must be rolled back on failure');
    assert.equal(fs.existsSync(path.dirname(pluginDir)), false, 'newly created empty plugins/ dir must be removed on rollback');
    assert.equal(fs.existsSync(sidecarPath), false, 'fresh Antigravity sidecar must be rolled back on failure');
    assert.equal(fs.existsSync(path.dirname(sidecarPath)), false, 'fresh Antigravity sidecar directory must be removed completely on rollback');
    assert.equal(fs.existsSync(path.join(agConfigDir, 'sidecars')), false, 'newly created empty sidecars/ dir must be removed on rollback');
    assert.equal(fs.existsSync(agConfigDir), true, 'preexisting ~/.gemini/config must be preserved on rollback');

    // A subsequent --antigravity install in the same homeDir must succeed cleanly (no unmarked leftover directory).
    const retry = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--antigravity must not invoke CLIs'); },
    });
    assert.equal(fs.existsSync(path.join(retry.antigravityDestination, 'plugin.json')), true);
    assert.equal(fs.existsSync(retry.antigravitySidecarPath), true);
  }

  // 2. Re-install idempotency + upgrade rollback restores previous plugin and previous sidecar
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });

    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const second = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    assert.equal(second.antigravityDestination, first.antigravityDestination);
    assert.equal(second.antigravitySidecarBackup, null, 'unchanged sidecar.json needs no rewrite or backup');

    // Run a third time to verify backup pruning bounds identical backups in ~/.gemini/config/ (never inside watched plugins/).
    await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const configBackups = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`));
    assert.equal(configBackups.length, 1, 'identical Antigravity backups in configDir should be pruned to one');
    const pluginEntries = fs.readdirSync(path.join(agConfigDir, 'plugins'));
    assert.deepEqual(pluginEntries, [PLUGIN_NAME], 'watched plugins/ directory must only contain real plugin folders, never .stage-* or .backup-*');

    // Customize sidecar.json to simulate an upgrade changing sidecar content, then fail during --all
    const priorSidecar = JSON.stringify({ command: 'node', args: ['/prior/antigravity-host.mjs'], restart_policy: 'always' }, null, 2) + '\n';
    fs.writeFileSync(first.antigravitySidecarPath, priorSidecar);

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated upgrade failure');
          return '[]';
        },
      }),
      /claude plugin install failed/,
    );
    assert.equal(fs.existsSync(path.join(first.antigravityDestination, 'plugin.json')), true, 'prior Antigravity plugin must remain intact');
    assert.equal(fs.readFileSync(first.antigravitySidecarPath, 'utf8'), priorSidecar, 'prior sidecar.json must be restored on rollback');
  }

  // 3. prepareInstallation rollback when sidecar write itself fails inside writeJsonAtomic after plugin staging
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const sidecarDir = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host');
    const sidecarBackupDir = path.join(sidecarDir, '.multi-agent-bridge-backups');
    // Seed sidecarDir/.bridge-installed so assertSidecarDirectoryOwned passes and plugin staging runs first,
    // while leaving .multi-agent-bridge-backups unmarked so privateBackupFolder inside writeJsonAtomic fails post-staging.
    fs.mkdirSync(sidecarBackupDir, { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
    const agPluginsDir = path.join(agConfigDir, 'plugins');
    let pluginStagedBeforeFailure = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(agPluginsDir, PLUGIN_NAME)) {
        pluginStagedBeforeFailure = true;
      }
      return original(from, to);
    });
    assert.throws(
      () => prepareInstallation({ homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} }),
      /not installer-owned/,
    );
    unhookRename();
    assert.equal(pluginStagedBeforeFailure, true, 'plugin staging must have run before writeJsonAtomic failed');
    assert.equal(
      fs.existsSync(path.join(agPluginsDir, PLUGIN_NAME)),
      false,
      'Antigravity plugin stage must be rolled back when sidecar write fails',
    );
    assert.equal(
      fs.existsSync(agPluginsDir),
      false,
      'newly created empty plugins/ directory must be removed on rollback',
    );
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'rollback must leave no .stage-* directories behind in configDir',
    );
  }
});

test('C1: staged scripts/antigravity-host.mjs without ambient MULTI_AGENT_BRIDGE_STATE_DIR publishes antigravity-host.json to pinned config/mcp-source.json stateDir', async t => {
  // Node runs after hooks in registration order. Close resources before the
  // fixture removes the child's Windows cwd, even on a failed assertion.
  let lsServer, child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('close', resolve); child.kill(); });
    }
    if (lsServer?.listening) await new Promise(resolve => {
      lsServer.close(resolve);
      lsServer.closeAllConnections();
    });
  });
  const { homeDir } = installerFixture(t);
  const pinnedStateDir = path.join(homeDir, 'pinned-sidecar-state');
  const prepared = await main(['--antigravity'], {
    homeDir,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir },
    log() {},
    execute() { assert.fail('--antigravity must not invoke CLIs'); },
  });

  // Start a lightweight loopback HTTP server acting as the Antigravity LS.
  lsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise((resolve, reject) => {
    lsServer.once('error', reject);
    lsServer.listen(0, '127.0.0.1', () => { lsServer.off('error', reject); resolve(); });
  });
  const lsAddress = `127.0.0.1:${lsServer.address().port}`;

  const decoyHome = path.join(homeDir, 'decoy-home');
  fs.mkdirSync(decoyHome, { recursive: true });
  const sidecarScript = path.join(prepared.antigravityDestination, 'scripts', 'antigravity-host.mjs');
  const childEnv = {
    HOME: decoyHome,
    USERPROFILE: decoyHome,
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'c1-pinned-csrf-token',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
  child = spawn(process.execPath, [sidecarScript, '--exit-on-stdin-close'], {
    cwd: decoyHome,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.resume();

  const hostFile = path.join(pinnedStateDir, 'antigravity-host.json');
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(hostFile) && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`staged sidecar exited early (${child.exitCode})`);
    await delay(25);
  }
  assert.equal(fs.existsSync(hostFile), true, 'expected registration in the pinned state directory');
  const published = readJson(hostFile);
  assert.equal(published.pid, child.pid);
  assert.equal(fs.existsSync(path.join(decoyHome, '.local', 'share', 'multi-agent-bridge')), false, 'must not write to decoy home default state dir');

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('staged sidecar did not exit on stdin EOF')), 10_000);
    child.once('close', code => { clearTimeout(timer); resolve(code); });
    child.stdin.end();
  });
  assert.equal(exitCode, 0, 'staged sidecar failed to exit cleanly');
  assert.equal(fs.existsSync(hostFile), false, 'antigravity-host.json must be removed on clean sidecar exit');
});

test('Installer H3 / M5 / M6: unmanaged sidecar refused, no Claude hooks in Antigravity plugin dir, and failed preflight never creates ~/.gemini/config', async t => {
  // H3: Unmanaged ~/.gemini/config/sidecars/multi-agent-bridge-host/ without .bridge-installed marker is refused without overwriting.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const sidecarDir = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host');
    const sidecarPath = path.join(sidecarDir, 'sidecar.json');
    const customSidecar = JSON.stringify({ command: 'custom-user-sidecar', args: ['--keep'] }, null, 2) + '\n';
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.writeFileSync(sidecarPath, customSidecar);

    await assert.rejects(
      main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /not installer-owned/,
    );
    assert.equal(fs.readFileSync(sidecarPath, 'utf8'), customSidecar, 'unmanaged sidecar.json must not be overwritten');
    assert.equal(fs.existsSync(path.join(agConfigDir, 'plugins', PLUGIN_NAME)), false, 'plugin stage must not be left behind');
  }

  // M5: Antigravity plugin dir must NOT contain Claude-only hooks/hooks.json or hooks/receive.js.
  {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'hooks.json')), false, 'hooks/hooks.json must be excluded from Antigravity stage');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'receive.js')), false, 'hooks/receive.js must be excluded from Antigravity stage');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks.json')), true, 'root Antigravity hooks.json must exist');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'antigravity-caller.mjs')), true);
  }

  // M6 + 2B-L1: Failed --antigravity preflight (including ${...} env overrides) must NOT create ~/.gemini/config/ or ~/.gemini/.
  for (const [label, makeEnv] of [
    ['invalid SSH alias', () => ({ MULTI_AGENT_BRIDGE_SSH_HOST: '-bad-option' })],
    ['legacy env var', () => ({ CLAUDE_CODEX_BRIDGE_STATE_DIR: '/tmp/legacy' })],
    ['${...} stateDir override', homeDir => ({ MULTI_AGENT_BRIDGE_STATE_DIR: path.join(homeDir, '${SECRET}', 'state') })],
    ['${...} antigravity bin override', homeDir => ({ MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: path.join(homeDir, '${SECRET}', 'agy') })],
  ]) {
    const { homeDir } = installerFixture(t);
    const geminiDir = path.join(homeDir, '.gemini');
    assert.equal(fs.existsSync(geminiDir), false);
    await assert.rejects(
      main(['--antigravity'], { homeDir, env: makeEnv(homeDir), log() {}, execute() { assert.fail('must not run CLIs'); } }),
      undefined,
      `expected --antigravity preflight failure for ${label}`,
    );
    assert.equal(fs.existsSync(path.join(geminiDir, 'config')), false, `failed preflight (${label}) must not create ~/.gemini/config`);
    assert.equal(fs.existsSync(geminiDir), false, `failed preflight (${label}) must not create ~/.gemini`);
  }

  // 2B-L2: ~/.gemini existing as a regular file must not crash --all (skips Antigravity cleanly).
  {
    const { homeDir } = installerFixture(t);
    fs.writeFileSync(path.join(homeDir, '.gemini'), 'regular file, not a directory');
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not run CLIs'); },
    });
    assert.equal(prepared.antigravity, false);
    assert.equal(prepared.antigravityDestination, null);
    assert.equal(fs.existsSync(path.join(prepared.destination, 'package.json')), true);
  }
});

function hookFs(t, methodName, wrap) {
  const original = fs[methodName];
  fs[methodName] = wrap(original);
  t.after(() => { fs[methodName] = original; });
  return () => { fs[methodName] = original; };
}

function rewriteStageMarker(stageDir) {
  const lines = [];
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile() && rel !== '.bridge-installed') {
        const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        lines.push(`sha256 ${digest} ${rel}`);
      }
    }
  };
  walk(stageDir, '');
  fs.writeFileSync(path.join(stageDir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
}

function seedPriorAntigravityRelease(agDestination, { version, staleFiles = {}, removeFiles = [], extraEdits = {} }) {
  for (const rel of ['plugin.json', 'config/plugin-source.json', 'package.json']) {
    const file = path.join(agDestination, rel);
    const data = readJson(file);
    data.version = version;
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  }
  for (const [rel, content] of Object.entries(extraEdits)) {
    const file = path.join(agDestination, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  for (const [rel, content] of Object.entries(staleFiles)) {
    const file = path.join(agDestination, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  for (const rel of removeFiles) {
    fs.rmSync(path.join(agDestination, rel), { force: true });
  }
  rewriteStageMarker(agDestination);
  assert.equal(antigravityStageKind(agDestination), 'owned');
}

function assertPrivateAcl(files) {
  if (process.platform !== 'win32') {
    for (const file of files) {
      assert.equal(fs.statSync(file).mode & 0o077, 0, `expected private POSIX permissions on ${file}`);
    }
    return;
  }
  const program = [
    '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$files=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())).Split([char]0)',
    'foreach($file in $files) {',
    '  if (-not $file) { continue }',
    '  foreach($r in (Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {',
    '    if ($r.AccessControlType -eq "Allow" -and $r.IdentityReference -ne $me) { exit 2 }',
    '  }',
    '}',
    'exit 0',
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', program], {
    input: Buffer.from(files.join('\0')).toString('base64') + '\n',
    env: process.env,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(result.status, 0, 'in-place updated files and snapshot backup must grant access only to the current user');
}

test('releaseOwnCwd preserves work subdirectories under a source checkout', { skip: process.platform !== 'win32' }, t => {
  const { homeDir } = installerFixture(t);
  const pluginDir = path.join(homeDir, 'checkout');
  const fakeBin = path.join(pluginDir, 'work', 'desktop-bridge-tests', 'case-test', 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'scripts'));
  const moduleUrl = pathToFileURL(path.join(pluginDir, 'scripts', 'antigravity-host.mjs'));
  const saved = process.cwd();
  try {
    process.chdir(fakeBin);
    releaseOwnCwd(moduleUrl);
    assert.ok(fs.realpathSync.native(process.cwd()) === fs.realpathSync.native(fakeBin));
    process.chdir(pluginDir);
    releaseOwnCwd(moduleUrl);
    assert.ok(process.cwd() === path.parse(pluginDir).root);
  } finally {
    process.chdir(saved);
  }
});

test('releaseOwnCwd releases Windows cwd locks for plugin-owned directories while preserving unrelated directories', { skip: process.platform !== 'win32' }, async t => {
  const { homeDir } = installerFixture(t);
  const pluginDir = path.join(homeDir, 'staged-plugin');
  const hooksDir = path.join(pluginDir, 'hooks');
  const nestedSidecarDir = path.join(pluginDir, 'sidecars', 'multi-agent-bridge-host');
  const siblingPrefixDir = path.join(homeDir, 'staged-plugin-other');
  const unrelatedDir = path.join(homeDir, 'unrelated-workspace');
  for (const dir of [path.join(pluginDir, 'scripts'), hooksDir, nestedSidecarDir, siblingPrefixDir, unrelatedDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const entryPointUrl = new URL('../lib/entry-point.mjs', import.meta.url).href;
  const moduleUrl = new URL('scripts/mcp.mjs', `file:///${pluginDir.replace(/\\/g, '/')}/`).href;

  const probe = (cwd, holdOpen = false) => new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { releaseOwnCwd } from ${JSON.stringify(entryPointUrl)};
         releaseOwnCwd(${JSON.stringify(moduleUrl)});
         process.stdout.write('CWD:' + process.cwd() + '\\n');
         ${holdOpen ? 'process.stdin.resume();' : ''}`,
      ],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let out = '';
    const timer = setTimeout(() => reject(new Error('releaseOwnCwd probe timed out')), 10_000);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolve({ cwd: out.slice('CWD:'.length, nl), child });
      }
    });
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => {
      if (!out.includes('\n')) { clearTimeout(timer); reject(new Error(`probe exited early (${code})`)); }
    });
  });

  const waitClose = child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('close', () => resolve());
  });

  // Descendant directories inside pluginRoot release cwd so pluginDir can be renamed while running.
  const hooksProbe = await probe(hooksDir, true);
  assert.notEqual(hooksProbe.cwd.toLowerCase(), hooksDir.toLowerCase());
  const nestedProbe = await probe(nestedSidecarDir, true);
  assert.notEqual(nestedProbe.cwd.toLowerCase(), nestedSidecarDir.toLowerCase());

  const renamedDir = path.join(homeDir, 'staged-plugin-renamed');
  fs.renameSync(pluginDir, renamedDir);
  assert.equal(fs.existsSync(renamedDir), true);
  fs.renameSync(renamedDir, pluginDir);
  hooksProbe.child.stdin.end();
  nestedProbe.child.stdin.end();
  await Promise.all([waitClose(hooksProbe.child), waitClose(nestedProbe.child)]);

  // Sibling directory sharing pluginDir prefix and unrelated directory must NOT have cwd changed.
  const siblingProbe = await probe(siblingPrefixDir, false);
  assert.equal(fs.realpathSync(siblingProbe.cwd).toLowerCase(), fs.realpathSync(siblingPrefixDir).toLowerCase());
  await waitClose(siblingProbe.child);
  const unrelatedProbe = await probe(unrelatedDir, false);
  assert.equal(fs.realpathSync(unrelatedProbe.cwd).toLowerCase(), fs.realpathSync(unrelatedDir).toLowerCase());
  await waitClose(unrelatedProbe.child);
});

test('Windows in-place live-upgrade fallback succeeds under persistent EPERM/EBUSY directory lock, orders manifests last, prunes stale files, and preserves private ACLs', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  const agPluginsDir = path.join(agConfigDir, 'plugins');
  fs.mkdirSync(agPluginsDir, { recursive: true });
  if (process.platform === 'win32') {
    // Mirror test/install-safety.test.mjs: grant Users read/execute on plugins/ to verify neither
    // updated plugin files nor snapshot backup files inherit a shared reader principal.
    assert.equal(
      spawnSync('icacls.exe', [agPluginsDir, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { stdio: 'ignore', windowsHide: true }).status,
      0,
    );
  }

  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not invoke CLIs'); } });
  const agDestination = first.antigravityDestination;
  const currentVersion = readJson(path.join(repoRoot, 'package.json')).version;
  const currentMcpScript = fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8');
  const priorMcpScript = `${currentMcpScript}\n// v1.0.0 prior\n`;
  const priorBridgeService = `${fs.readFileSync(path.join(agDestination, 'lib', 'bridge-service.mjs'), 'utf8')}\n// v1.0.0 prior\n`;

  seedPriorAntigravityRelease(agDestination, {
    version: '1.0.0',
    extraEdits: {
      'scripts/mcp.mjs': priorMcpScript,
      'lib/bridge-service.mjs': priorBridgeService,
    },
    staleFiles: {
      'lib/obsolete-v1/old-helper.mjs': 'export const obsolete = true;\n',
    },
    removeFiles: ['lib/diagnostics.mjs'],
  });

  const renamedTargets = [];
  let dirRenameBlocked = 0;
  hookFs(t, 'renameSync', original => (from, to) => {
    const resolvedFrom = path.resolve(String(from));
    const resolvedTo = path.resolve(String(to));
    assert.equal(
      resolvedTo.startsWith(path.resolve(agPluginsDir) + path.sep) && path.basename(resolvedTo).includes('.tmp'),
      false,
      `must never place temporary files inside watched plugins/: ${resolvedTo}`,
    );
    if (resolvedFrom === path.resolve(agDestination) && path.basename(resolvedTo).startsWith(`.${PLUGIN_NAME}.backup-`)) {
      dirRenameBlocked++;
      throw Object.assign(new Error('simulated persistent directory watcher lock'), { code: dirRenameBlocked % 2 === 1 ? 'EPERM' : 'EBUSY' });
    }
    if (resolvedTo.startsWith(path.resolve(agDestination) + path.sep)) {
      renamedTargets.push(path.relative(agDestination, resolvedTo).split(path.sep).join('/'));
    }
    return original(from, to);
  });

  const logs = [];
  const upgraded = await main(['--antigravity'], {
    homeDir,
    env: {},
    log: line => logs.push(line),
    execute() { assert.fail('must not invoke CLIs'); },
    liveUpgrade: { enabled: true, dirTimeoutMs: 40, fileTimeoutMs: 40 },
  });

  assert.ok(dirRenameBlocked >= 1, 'directory rename fast path must have been attempted before falling back');
  assert.equal(upgraded.antigravityInPlaceReplaced, true);
  assert.equal(antigravityStageKind(agDestination), 'owned');
  assert.equal(antigravityStageKind(upgraded.antigravityBackupDirectory), 'owned');

  // Changed files updated, newly added file created, stale file & empty obsolete directory pruned.
  assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, currentVersion);
  assert.equal(fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8'), currentMcpScript);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'diagnostics.mjs')), true);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'obsolete-v1', 'old-helper.mjs')), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'obsolete-v1')), false);

  // Snapshot backup captured complete v1.0.0 tree including stale file.
  assert.equal(readJson(path.join(upgraded.antigravityBackupDirectory, 'plugin.json')).version, '1.0.0');
  assert.equal(fs.readFileSync(path.join(upgraded.antigravityBackupDirectory, 'scripts', 'mcp.mjs'), 'utf8'), priorMcpScript);
  assert.equal(
    fs.readFileSync(path.join(upgraded.antigravityBackupDirectory, 'lib', 'obsolete-v1', 'old-helper.mjs'), 'utf8'),
    'export const obsolete = true;\n',
  );

  // Byte-identical files were skipped, and manifests/triggers moved strictly AFTER runtime files.
  assert.equal(renamedTargets.includes('assets/bridge.svg'), false, 'byte-identical files must be skipped');
  const runtimeIdx = Math.max(
    renamedTargets.indexOf('lib/bridge-service.mjs'),
    renamedTargets.indexOf('lib/diagnostics.mjs'),
    renamedTargets.indexOf('scripts/mcp.mjs'),
  );
  assert.ok(runtimeIdx >= 0);
  for (const trigger of ['plugin.json', 'package.json', '.bridge-installed']) {
    const idx = renamedTargets.indexOf(trigger);
    assert.ok(idx > runtimeIdx, `${trigger} must be updated after runtime files (order: ${renamedTargets.join(', ')})`);
  }
  assert.equal(renamedTargets.at(-1), '.bridge-installed', '.bridge-installed must be updated strictly last');

  // Zero .tmp or .stage-* left in plugins/ or configDir.
  assert.deepEqual(fs.readdirSync(agPluginsDir), [PLUGIN_NAME]);
  const configEntries = fs.readdirSync(agConfigDir);
  assert.equal(configEntries.some(name => name.includes('.tmp') || name.startsWith(`.${PLUGIN_NAME}.stage-`)), false);

  // Private ACL preserved on updated files and snapshot backup.
  assertPrivateAcl([
    path.join(agDestination, 'config', 'mcp-source.json'),
    path.join(agDestination, 'scripts', 'mcp.mjs'),
    upgraded.antigravityBackupDirectory,
    path.join(upgraded.antigravityBackupDirectory, 'config', 'mcp-source.json'),
  ]);

  // Post-install output clearly notes the in-place live update and restart instruction.
  const output = logs.join('\n');
  assert.match(output, /updated in place while Antigravity was running/i);
  assert.match(output, /antigravity-host\.mjs/);
});

test('In-place rollback restores prior Antigravity version and removes newly added files on --all or sidecar.json failure while directory rename stays locked', async t => {
  // Case 1: --all failure during Claude CLI after in-place Antigravity sync
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const agDestination = first.antigravityDestination;
    const priorMcp = `${fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8')}\n// prior-all-rollback\n`;
    const priorSidecar = JSON.stringify({ command: 'node', args: ['/prior/host.mjs'], restart_policy: 'always' }, null, 2) + '\n';
    fs.writeFileSync(first.antigravitySidecarPath, priorSidecar);

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': priorMcp },
      staleFiles: { 'lib/obsolete-v1/keep-on-rollback.mjs': 'export const restored = true;\n' },
      removeFiles: ['lib/diagnostics.mjs'],
    });

    const unhook = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent EBUSY on agDestination'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude install failure');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhook();

    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8'), priorMcp);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'obsolete-v1', 'keep-on-rollback.mjs')), true);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'diagnostics.mjs')), false, 'newly added file must be removed on in-place rollback');
    assert.equal(fs.readFileSync(first.antigravitySidecarPath, 'utf8'), priorSidecar);
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`) || name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }

  // Case 2: sidecar.json write failure inside prepareInstallation after in-place plugin sync
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const agDestination = first.antigravityDestination;
    const priorMcp = `${fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8')}\n// prior-sidecar-rollback\n`;

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': priorMcp },
      staleFiles: { 'lib/obsolete-v1/keep-sidecar-rollback.mjs': 'export const restored = true;\n' },
      removeFiles: ['lib/diagnostics.mjs'],
    });

    // Customize sidecar.json and sabotage its .multi-agent-bridge-backups marker so writeJsonAtomic fails post-staging.
    const sidecarDir = path.dirname(first.antigravitySidecarPath);
    const sidecarBackupDir = path.join(sidecarDir, '.multi-agent-bridge-backups');
    fs.writeFileSync(first.antigravitySidecarPath, '{"command":"node","args":["/trigger/rewrite.mjs"]}\n');
    fs.rmSync(sidecarBackupDir, { recursive: true, force: true });
    fs.mkdirSync(sidecarBackupDir, { recursive: true });

    const unhook = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent EPERM on agDestination'), { code: 'EPERM' });
      }
      return original(from, to);
    });

    assert.throws(
      () => prepareInstallation({
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /not installer-owned/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhook();

    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8'), priorMcp);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'obsolete-v1', 'keep-sidecar-rollback.mjs')), true);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'diagnostics.mjs')), false);
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`) || name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }
});

test('Mid-sync per-file persistent EBUSY rolls back partial writes cleanly, and failed restore triggers predecessor crash recovery before stageKind check', async t => {
  // Case 1: Clean mid-sync rollback after earlier files were already updated/added
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const agDestination = first.antigravityDestination;
    const priorMcp = `${fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8')}\n// prior-mid-sync\n`;
    const priorBridgeService = `${fs.readFileSync(path.join(agDestination, 'lib', 'bridge-service.mjs'), 'utf8')}\n// prior-mid-sync\n`;

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: {
        'scripts/mcp.mjs': priorMcp,
        'lib/bridge-service.mjs': priorBridgeService,
      },
      staleFiles: { 'lib/obsolete-v1/prior-only.mjs': 'export const priorOnly = 1;\n' },
      removeFiles: ['lib/diagnostics.mjs'],
    });

    const lockedTarget = path.resolve(agDestination, 'scripts', 'mcp.mjs');
    let sawPartialWrite = false;
    const unhook = hookFs(t, 'renameSync', original => (from, to) => {
      const resolvedFrom = path.resolve(String(from));
      const resolvedTo = path.resolve(String(to));
      if (resolvedFrom === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (resolvedTo === lockedTarget) {
        // Confirm earlier alphabetical runtime files were already synced before this failure.
        sawPartialWrite = fs.existsSync(path.join(agDestination, 'lib', 'diagnostics.mjs'));
        throw Object.assign(new Error('persistent file EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not invoke CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /scripts[\\/]mcp\.mjs/.test(error.message) &&
        /EBUSY/.test(error.message) &&
        /restored/i.test(error.message) &&
        /Fully quit Antigravity/.test(error.message) &&
        !/Rollback could not finish/.test(error.message),
    );
    unhook();

    assert.equal(sawPartialWrite, true, 'partial writes must have occurred before mid-sync failure');
    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(agDestination, 'lib', 'bridge-service.mjs'), 'utf8'), priorBridgeService);
    assert.equal(fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8'), priorMcp);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'obsolete-v1', 'prior-only.mjs')), true);
    assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'diagnostics.mjs')), false, 'newly added file must be removed on mid-sync rollback');
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)), []);
  }

  // Case 2: Failed mid-sync restore preserves temporary + backup, and next run detects predecessor BEFORE stageKind
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const agDestination = first.antigravityDestination;
    const priorMcp = `${fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8')}\n// prior-crash-test\n`;
    const priorBridgeService = `${fs.readFileSync(path.join(agDestination, 'lib', 'bridge-service.mjs'), 'utf8')}\n// prior-crash-test\n`;

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: {
        'scripts/mcp.mjs': priorMcp,
        'lib/bridge-service.mjs': priorBridgeService,
      },
      removeFiles: ['lib/diagnostics.mjs'],
    });

    const lockedForward = path.resolve(agDestination, 'scripts', 'mcp.mjs');
    const lockedRestore = path.resolve(agDestination, 'lib', 'bridge-service.mjs');
    let failedForward = false;
    const unhook = hookFs(t, 'renameSync', original => (from, to) => {
      const resolvedFrom = path.resolve(String(from));
      const resolvedTo = path.resolve(String(to));
      if (resolvedFrom === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (resolvedTo === lockedForward) {
        failedForward = true;
        throw Object.assign(new Error('persistent forward EBUSY'), { code: 'EBUSY' });
      }
      if (failedForward && resolvedTo === lockedRestore) {
        throw Object.assign(new Error('persistent restore EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not invoke CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      /Rollback could not finish.*preserved predecessor/,
    );
    unhook();

    const stages = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`));
    const backups = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`));
    assert.equal(stages.length, 1, 'failed mid-sync restore must preserve .stage-* for crash detection');
    assert.equal(backups.length, 1, 'failed mid-sync restore must preserve .backup-*');
    const preservedBackup = path.join(agConfigDir, backups[0]);

    // agDestination now has newly added lib/diagnostics.mjs while still carrying v1.0.0 .bridge-installed -> stageKind is null.
    assert.equal(antigravityStageKind(agDestination), null);

    // Retry must report predecessor recovery pointing to preservedBackup (checked BEFORE stageKind!).
    await assert.rejects(
      main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not invoke CLIs'); } }),
      error => error.message.includes(path.basename(preservedBackup)) && !error.message.includes(homeDir) && /did not finish cleanly/i.test(error.message),
    );
  }
});

function busyStageFixture(t, { fileTimeoutMs = 0, fresh = false, ...prior }) {
  const { homeDir } = installerFixture(t);
  const install = () => prepareInstallation({
    homeDir, env: {}, log() {}, codex: false, claude: false, antigravity: true,
    liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs },
  });
  const busy = () => { throw Object.assign(new Error('simulated sharing lock'), { code: 'EBUSY' }); };
  const destination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
  if (fresh) {
    fs.mkdirSync(destination, { recursive: true });
    hookFs(t, 'rmdirSync', rmdir => (dir, opts) => dir === destination ? busy() : rmdir(dir, opts));
  } else {
    install();
    seedPriorAntigravityRelease(destination, { version: '1.0.0', ...prior });
  }
  let rename = fs.renameSync;
  hookFs(t, 'renameSync', () => (from, to) => from === destination ? busy() : rename(from, to));
  return { homeDir, destination, install, busy, onRename(wrap) { rename = wrap(rename); } };
}

test('Busy stage rollback preserves unrelated files created during publication and reports incomplete recovery', t => {
  const { destination, install, busy, onRename } = busyStageFixture(t, {
    extraEdits: { 'README.md': 'prior', 'scripts/mcp.mjs': 'prior' },
  });
  const notes = path.join(destination, 'notes.txt');
  const first = path.join(destination, 'README.md');
  let blocked = false;
  onRename(rename => (from, to) => {
    if (to === path.join(destination, 'scripts', 'mcp.mjs')) {
      blocked = true;
      busy();
    }
    rename(from, to);
    if (!blocked && to === first) fs.writeFileSync(notes, 'private notes');
  });
  let failure;
  try { install(); } catch (error) { failure = error; }
  assert.ok(blocked);
  assert.ok(fs.existsSync(notes), 'unrelated notes were deleted');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'private notes');
  assert.equal(fs.readFileSync(first, 'utf8'), 'prior');
  assert.match(failure?.message, /Rollback could not finish/);
});

test('Busy stage rollback does not overwrite concurrent edits to a newly published file', t => {
  const { destination, install, busy, onRename } = busyStageFixture(t, {
    extraEdits: { 'README.md': 'prior', 'scripts/mcp.mjs': 'prior' },
  });
  const edited = path.join(destination, 'README.md');
  onRename(rename => (from, to) => {
    if (to === path.join(destination, 'scripts', 'mcp.mjs')) {
      fs.writeFileSync(edited, 'concurrent edit');
      busy();
    }
    return rename(from, to);
  });
  assert.throws(install, /Rollback could not finish/);
  assert.equal(fs.readFileSync(edited, 'utf8'), 'concurrent edit');
});

test('Busy stage keeps files created after backup and same-size edits made during an unlink retry', t => {
  const { destination, install, busy } = busyStageFixture(t, {
    fileTimeoutMs: 2000, staleFiles: { 'lib/obsolete.mjs': 'prior' },
  });
  const stale = path.join(destination, 'lib', 'obsolete.mjs');
  const notes = path.join(destination, 'notes.txt');
  hookFs(t, 'copyFileSync', copy => (from, to, flags) => {
    copy(from, to, flags);
    if (from === path.join(destination, '.bridge-installed')) fs.writeFileSync(notes, 'private notes');
  });
  let edited = false;
  hookFs(t, 'unlinkSync', unlink => file => {
    if (!edited && file === stale) {
      edited = true;
      fs.writeFileSync(stale, 'edits');
      busy();
    }
    return unlink(file);
  });
  assert.throws(install, /Rollback could not finish/);
  assert.equal(fs.readFileSync(stale, 'utf8'), 'edits');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'private notes');
});

test('Busy stage cleanup on fresh install keeps a file created by another writer', t => {
  const { destination, install, busy, onRename } = busyStageFixture(t, { fresh: true });
  const notes = path.join(destination, 'notes.txt');
  const first = path.join(destination, 'README.md');
  onRename(rename => (from, to) => {
    if (to === path.join(destination, 'scripts', 'mcp.mjs')) busy();
    rename(from, to);
    if (to === first) fs.writeFileSync(notes, 'private notes');
  });
  assert.throws(install, /Cleanup could not finish/);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'private notes');
  assert.equal(fs.existsSync(first), false);
});

for (const operation of ['publish', 'restore', 'unlink']) {
  test('Busy stage rechecks ancestors before retrying ' + operation, t => {
    const removing = operation === 'unlink';
    const targetName = removing ? 'obsolete.mjs' : 'bridge-service.mjs';
    const { destination, homeDir, install, busy, onRename } = busyStageFixture(t, {
      fileTimeoutMs: 2000,
      extraEdits: { 'lib/bridge-service.mjs': 'prior', 'scripts/mcp.mjs': 'prior' },
      staleFiles: { 'lib/obsolete.mjs': 'prior' },
    });
    const lib = path.join(destination, 'lib');
    const target = path.join(lib, targetName);
    const outside = path.join(homeDir, 'separate');
    const outsideFile = path.join(outside, targetName);
    let expected, restoring = false;
    const swap = () => {
      expected = fs.readFileSync(target);
      fs.mkdirSync(outside);
      fs.writeFileSync(outsideFile, expected);
      fs.renameSync(lib, path.join(homeDir, 'original-lib'));
      fs.symlinkSync(outside, lib, process.platform === 'win32' ? 'junction' : 'dir');
      busy();
    };
    onRename(rename => (from, to) => {
      if (operation === 'restore' && to === path.join(destination, 'scripts', 'mcp.mjs')) {
        restoring = true;
        throw new Error('forced rollback');
      }
      if (!removing && !expected && to === target && (operation === 'publish' || restoring)) swap();
      return rename(from, to);
    });
    hookFs(t, 'unlinkSync', unlink => file => {
      if (removing && !expected && file === target) swap();
      return unlink(file);
    });
    assert.throws(install, /symbolic link|Rollback could not finish/);
    assert.ok(expected);
    assert.ok(fs.existsSync(outsideFile) && fs.readFileSync(outsideFile).equals(expected), 'retry crossed the swapped ancestor');
  });
}

test('Cross-version Antigravity backup pruning keeps only the single newest predecessor while preserving locally edited backups untouched', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');

  // Install v1.0.0 -> upgrade to v1.1.0 -> upgrade to current version.
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const agDestination = first.antigravityDestination;
  const baseMcp = fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8');

  seedPriorAntigravityRelease(agDestination, {
    version: '1.0.0',
    extraEdits: { 'scripts/mcp.mjs': `${baseMcp}\n// release 1.0.0\n` },
  });
  const second = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const backupV1 = second.antigravityBackupDirectory;
  assert.equal(readJson(path.join(backupV1, 'plugin.json')).version, '1.0.0');

  seedPriorAntigravityRelease(agDestination, {
    version: '1.1.0',
    extraEdits: { 'scripts/mcp.mjs': `${baseMcp}\n// release 1.1.0\n` },
  });
  const third = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const backupV2 = third.antigravityBackupDirectory;
  assert.equal(readJson(path.join(backupV2, 'plugin.json')).version, '1.1.0');

  // Unmodified v1.0.0 backup must have been pruned, leaving only the single newest predecessor backup (v1.1.0).
  const backupsAfterCrossVersion = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`));
  assert.deepEqual(backupsAfterCrossVersion, [path.basename(backupV2)]);
  assert.equal(fs.existsSync(backupV1), false, 'older unmodified cross-version backup should be pruned');

  // Now flip 1 byte in scripts/mcp.mjs (same size, simulating a local edit without changing marker).
  const mcpPath = path.join(agDestination, 'scripts', 'mcp.mjs');
  const editedBytes = fs.readFileSync(mcpPath);
  editedBytes[0] ^= 1;
  fs.writeFileSync(mcpPath, editedBytes);

  const fourth = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const editedBackup = fourth.antigravityBackupDirectory;

  // Upgrade across another version and a subsequent release: editedBackup must NEVER be pruned.
  seedPriorAntigravityRelease(agDestination, {
    version: '1.2.0',
    extraEdits: { 'scripts/mcp.mjs': `${baseMcp}\n// release 1.2.0\n` },
  });
  const fifth = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const cleanBackupV12 = fifth.antigravityBackupDirectory;

  const sixth = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
  const newestCleanBackup = sixth.antigravityBackupDirectory;

  assert.equal(fs.existsSync(editedBackup), true, 'locally edited backup must NEVER be pruned');
  assert.deepEqual(fs.readFileSync(path.join(editedBackup, 'scripts', 'mcp.mjs')), editedBytes);
  assert.equal(fs.existsSync(cleanBackupV12), false, 'older unmodified backup v1.2.0 must be pruned');
  assert.equal(fs.existsSync(newestCleanBackup), true, 'newest unmodified predecessor backup must be kept');
  const remaining = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)).sort();
  assert.deepEqual(remaining, [path.basename(editedBackup), path.basename(newestCleanBackup)].sort());
});

test('R1 P1-1: snapshotDirectory copies .bridge-installed strictly last and antigravityStageKind rejects truncated backups', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const agDestination = first.antigravityDestination;
  seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });

  const copiedIntoBackup = [];
  let capturedBackupDir = null;
  hookFs(t, 'renameSync', original => (from, to) => {
    if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
      capturedBackupDir = path.resolve(String(to));
      throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
    }
    return original(from, to);
  });
  hookFs(t, 'copyFileSync', original => (src, dst, mode) => {
    const resolvedDst = path.resolve(String(dst));
    if (capturedBackupDir && resolvedDst.startsWith(capturedBackupDir + path.sep)) {
      copiedIntoBackup.push(path.relative(capturedBackupDir, resolvedDst).split(path.sep).join('/'));
    }
    return original(src, dst, mode);
  });

  const upgraded = await main(['--antigravity'], {
    homeDir,
    env: {},
    log() {},
    execute() { assert.fail('must not run CLIs'); },
    liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
  });

  assert.equal(upgraded.antigravityInPlaceReplaced, true);
  assert.ok(copiedIntoBackup.length > 5, 'snapshot must copy runtime files into backup');
  assert.equal(copiedIntoBackup.at(-1), '.bridge-installed', '.bridge-installed must be copied strictly last in snapshotDirectory');
  assert.equal(antigravityStageKind(upgraded.antigravityBackupDirectory), 'owned');

  // Truncated backup missing .bridge-installed (e.g. crash mid-snapshot) must be rejected by antigravityStageKind.
  const truncatedNoMarker = path.join(homeDir, 'truncated-no-marker');
  fs.cpSync(upgraded.antigravityBackupDirectory, truncatedNoMarker, { recursive: true });
  fs.unlinkSync(path.join(truncatedNoMarker, '.bridge-installed'));
  assert.equal(antigravityStageKind(truncatedNoMarker), null);

  // Defense-in-depth: backup WITH .bridge-installed but missing any file listed in its sha256 manifest must be rejected.
  const truncatedMissingFile = path.join(homeDir, 'truncated-missing-file');
  fs.cpSync(upgraded.antigravityBackupDirectory, truncatedMissingFile, { recursive: true });
  fs.unlinkSync(path.join(truncatedMissingFile, 'scripts', 'mcp.mjs'));
  assert.equal(antigravityStageKind(truncatedMissingFile), null);
});

test('R1 P1-2: locked empty obsolete subdir survives rollback and next upgrade, backup empty dirs stay unpruned, and locked empty root recovers on next install', async t => {
  // Part 1: Locked empty obsolete subdir survives syncStageInPlace without breaking rollback or next upgrade, while backups with empty dirs stay unpruned.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const lockedSubdir = path.join(agDestination, 'lib', 'obsolete-locked');

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/obsolete-locked/old.mjs': 'export const old = 1;\n' },
    });

    let blockDirRename = true;
    let blockSubdirRmdir = true;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (blockDirRename && path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (blockSubdirRmdir && path.resolve(String(target)) === path.resolve(lockedSubdir)) {
        throw Object.assign(new Error('locked empty subdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    // Rollback after syncStageInPlace leaves locked empty subdir must still succeed cleanly.
    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude install failure');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(lockedSubdir, 'old.mjs')), true, 'rollback must restore prior stale file');
    assert.equal(antigravityStageKind(agDestination), 'owned');

    // Forward upgrade with locked empty subdir succeeds and still passes stageKind (with allowEmptySubdirs: true).
    const upgraded = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    assert.equal(upgraded.antigravityInPlaceReplaced, true);
    assert.equal(fs.existsSync(path.join(lockedSubdir, 'old.mjs')), false);
    assert.equal(fs.existsSync(lockedSubdir), true, 'locked empty obsolete subdir remained on disk');
    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.equal(antigravityStageKind(agDestination, { allowEmptySubdirs: false }), null);

    // An empty .git directory must NEVER pass allowEmptySubdirs.
    const fakeGitDir = path.join(agDestination, '.git');
    fs.mkdirSync(fakeGitDir);
    assert.equal(antigravityStageKind(agDestination), null);
    fs.rmdirSync(fakeGitDir);
    assert.equal(antigravityStageKind(agDestination), 'owned');

    // Add a user-created empty directory to a backup: pruneAntigravityBackups must NOT delete that backup.
    const backupWithEmptyDir = upgraded.antigravityBackupDirectory;
    fs.mkdirSync(path.join(backupWithEmptyDir, 'user-empty-dir'));

    // Next upgrade succeeds even while lockedSubdir was left behind, and cleans it once unlocked.
    blockSubdirRmdir = false;
    const nextUpgrade = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    assert.equal(nextUpgrade.antigravityInPlaceReplaced, true);
    assert.equal(fs.existsSync(lockedSubdir), false, 'obsolete empty subdir should be removed once unlocked');

    blockDirRename = false;
    unhookRmdir();
    unhookRename();

    await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(fs.existsSync(backupWithEmptyDir), true, 'backup containing user-created empty dir must never be pruned');
    assert.ok(fs.readdirSync(agConfigDir).includes(path.basename(backupWithEmptyDir)));
  }

  // Part 2: Locked empty root agDestination left by fresh-install rollback recovers cleanly on next install.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });
    const agDestination = path.join(agConfigDir, 'plugins', PLUGIN_NAME);

    let blockRootLocks = true;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (blockRootLocks && path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('root agDestination rename EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (blockRootLocks && path.resolve(String(target)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('root agDestination rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    // Fresh --all install fails during Claude CLI -> rollback runs removeStageInPlace, leaving locked empty agDestination.
    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude fresh failure');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(fs.existsSync(agDestination), true, 'locked empty root destination survived rollback');
    assert.deepEqual(fs.readdirSync(agDestination), [], 'all files must have been removed from locked empty root');

    // Retry while root destination is still locked -> calls restrictDirectory + syncStageInPlace with backupDirectory = null.
    const retried = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    assert.equal(retried.antigravityInPlaceReplaced, true);
    assert.equal(retried.antigravityBackupDirectory, null);
    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.equal(fs.existsSync(path.join(agDestination, 'scripts', 'mcp.mjs')), true);
    assertPrivateAcl([agDestination, path.join(agDestination, 'config', 'mcp-source.json')]);

    // Also verify unlocked empty root destination is cleared via rmdirSync and installed via fast atomic rename.
    blockRootLocks = false;
    unhookRmdir();
    unhookRename();
    fs.rmSync(agDestination, { recursive: true, force: true });
    fs.mkdirSync(path.join(agDestination, 'empty-sub'), { recursive: true });
    const atomicAfterEmpty = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    assert.equal(atomicAfterEmpty.antigravityInPlaceReplaced, false);
    assert.equal(atomicAfterEmpty.antigravityBackupDirectory, null);
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }
});

test('R1 P1-3: case-only file and directory renames survive syncStageInPlace and restoreStageInPlace intact', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const agDestination = first.antigravityDestination;
  const expectedDiagnostics = fs.readFileSync(path.join(agDestination, 'lib', 'diagnostics.mjs'), 'utf8');

  // Seed v1.0.0 with a case-only renamed file (lib/Diagnostics.mjs) and case-only renamed directory (lib/providers/Antigravity).
  fs.renameSync(path.join(agDestination, 'lib', 'diagnostics.mjs'), path.join(agDestination, 'lib', 'Diagnostics.mjs'));
  fs.renameSync(path.join(agDestination, 'lib', 'providers', 'antigravity'), path.join(agDestination, 'lib', 'providers', 'Antigravity'));
  seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });
  assert.equal(fs.readdirSync(path.join(agDestination, 'lib')).includes('Diagnostics.mjs'), true);
  assert.equal(fs.readdirSync(path.join(agDestination, 'lib', 'providers')).includes('Antigravity'), true);

  hookFs(t, 'renameSync', original => (from, to) => {
    if (path.resolve(String(from)) === path.resolve(agDestination)) {
      throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
    }
    return original(from, to);
  });

  // 1. Late --all failure rolls back through restoreStageInPlace, restoring exact original casing without deleting the files.
  await assert.rejects(
    main(['--all'], {
      homeDir,
      env: {},
      log() {},
      execute(app, args) {
        if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure for case rollback');
        return '[]';
      },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    }),
    error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
  );
  const libEntriesAfterRollback = fs.readdirSync(path.join(agDestination, 'lib'));
  const providerEntriesAfterRollback = fs.readdirSync(path.join(agDestination, 'lib', 'providers'));
  assert.equal(libEntriesAfterRollback.includes('Diagnostics.mjs'), true, `expected Diagnostics.mjs restored, got: ${libEntriesAfterRollback.join(', ')}`);
  assert.equal(libEntriesAfterRollback.includes('diagnostics.mjs'), false);
  assert.equal(providerEntriesAfterRollback.includes('Antigravity'), true, `expected Antigravity restored, got: ${providerEntriesAfterRollback.join(', ')}`);
  assert.equal(providerEntriesAfterRollback.includes('antigravity'), false);
  assert.equal(antigravityStageKind(agDestination), 'owned');

  // 2. Forward in-place upgrade renames both file and directory to lowercase casing and preserves contents.
  const upgraded = await main(['--antigravity'], {
    homeDir,
    env: {},
    log() {},
    execute() { assert.fail('must not run CLIs'); },
    liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
  });
  assert.equal(upgraded.antigravityInPlaceReplaced, true);
  const libEntriesAfterUpgrade = fs.readdirSync(path.join(agDestination, 'lib'));
  const providerEntriesAfterUpgrade = fs.readdirSync(path.join(agDestination, 'lib', 'providers'));
  assert.equal(libEntriesAfterUpgrade.includes('diagnostics.mjs'), true, `expected diagnostics.mjs on disk, got: ${libEntriesAfterUpgrade.join(', ')}`);
  assert.equal(libEntriesAfterUpgrade.includes('Diagnostics.mjs'), false);
  assert.equal(providerEntriesAfterUpgrade.includes('antigravity'), true, `expected antigravity dir on disk, got: ${providerEntriesAfterUpgrade.join(', ')}`);
  assert.equal(providerEntriesAfterUpgrade.includes('Antigravity'), false);
  assert.equal(fs.readFileSync(path.join(agDestination, 'lib', 'diagnostics.mjs'), 'utf8'), expectedDiagnostics);
  assert.equal(antigravityStageKind(agDestination), 'owned');
});

test('R1 P2-1: normalizeWindowsDevicePath and releaseOwnCwd handle Windows 8.3 short paths and \\\\?\\ extended paths', async t => {
  // Cross-platform unit checks for \\?\ and \\?\UNC\ normalization.
  assert.equal(normalizeWindowsDevicePath('\\\\?\\C:\\Users\\Alice\\plugin'), 'C:\\Users\\Alice\\plugin');
  assert.equal(normalizeWindowsDevicePath('\\\\?\\d:\\work\\dir'), 'd:\\work\\dir');
  assert.equal(normalizeWindowsDevicePath('\\\\?\\UNC\\server\\share\\plugin'), '\\\\server\\share\\plugin');
  assert.equal(normalizeWindowsDevicePath('\\\\?\\unc\\server\\share\\plugin'), '\\\\server\\share\\plugin');
  assert.equal(normalizeWindowsDevicePath('C:\\Users\\Alice\\plugin'), 'C:\\Users\\Alice\\plugin');

  if (process.platform !== 'win32') return;

  const { homeDir } = installerFixture(t);
  const longPluginDir = path.join(homeDir, 'Long Plugin Folder Name');
  const hooksDir = path.join(longPluginDir, 'hooks');
  fs.mkdirSync(path.join(longPluginDir, 'scripts'), { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  const canonicalRoot = fs.realpathSync.native(longPluginDir);
  const expectedDriveRoot = path.parse(normalizeWindowsDevicePath(canonicalRoot)).root;

  // 1. Extended \\?\ prefix returned by realpathSync.native must normalize before path.relative and path.parse().root.
  {
    const origNative = fs.realpathSync.native;
    const origChdir = process.chdir;
    const origCwd = process.cwd;
    const chdirs = [];
    try {
      fs.realpathSync.native = p => {
        const resolved = origNative(p);
        return resolved.startsWith('\\\\?\\') ? resolved : `\\\\?\\${resolved}`;
      };
      process.cwd = () => hooksDir;
      process.chdir = dir => { chdirs.push(dir); };
      const moduleUrl = new URL('scripts/mcp.mjs', `file:///${longPluginDir.replace(/\\/g, '/')}/`).href;
      releaseOwnCwd(moduleUrl);
    } finally {
      fs.realpathSync.native = origNative;
      process.chdir = origChdir;
      process.cwd = origCwd;
    }
    assert.deepEqual(chdirs, [expectedDriveRoot]);
  }

  // 2. Windows 8.3 short path: realpathSync.native expands PROGRA~1-style 8.3 names even when JS realpathSync might not.
  {
    const shortResult = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${longPluginDir}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const shortPluginDir = shortResult.status === 0 ? shortResult.stdout.trim() : '';
    const effectiveShortDir = shortPluginDir && fs.existsSync(shortPluginDir) ? shortPluginDir : longPluginDir;
    const entryPointUrl = new URL('../lib/entry-point.mjs', import.meta.url).href;
    const shortModuleUrl = new URL('scripts/mcp.mjs', `file:///${effectiveShortDir.replace(/\\/g, '/')}/`).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { releaseOwnCwd } from ${JSON.stringify(entryPointUrl)};
         releaseOwnCwd(${JSON.stringify(shortModuleUrl)});
         process.stdout.write(process.cwd());`,
      ],
      { cwd: hooksDir, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(child.status, 0);
    assert.equal(child.stdout.toLowerCase(), expectedDriveRoot.toLowerCase());
  }
});

test('R1 P2-2: post-restore backupDirectory lock in undoInPlace does not falsely fail rollback, and backup pruning continues past a locked backup', async t => {
  // Part 1: Locked backupDirectory during undoInPlace cleanup must not fail rollback once destination is restored.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let backupLockHits = 0;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      if (String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        backupLockHits++;
        throw Object.assign(new Error('backup file locked EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude rollback error');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookUnlink();
    unhookRename();

    assert.ok(backupLockHits >= 1, 'locked backupDirectory unlink must have been triggered during undoInPlace');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), [], 'undo temporary stage must be removed so next install does not false-trigger crash recovery');
  }

  // Part 2: When one older prunable backup fails rmSync, pruneAntigravityBackups still prunes the other prunable backups.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;

    const oldBackup1 = path.join(agConfigDir, `.${PLUGIN_NAME}.backup-20250101000000001-11111111-1111-4111-8111-111111111111`);
    const oldBackup2 = path.join(agConfigDir, `.${PLUGIN_NAME}.backup-20250101000000002-22222222-2222-4222-8222-222222222222`);
    const oldBackup3 = path.join(agConfigDir, `.${PLUGIN_NAME}.backup-20250101000000003-33333333-3333-4333-8333-333333333333`);
    for (const dir of [oldBackup1, oldBackup2, oldBackup3]) fs.cpSync(agDestination, dir, { recursive: true });

    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      if (path.resolve(String(target)).startsWith(path.resolve(oldBackup2) + path.sep)) {
        throw Object.assign(new Error('simulated locked backup'), { code: 'EACCES' });
      }
      return original(target);
    });

    const prepared = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    unhookUnlink();

    assert.equal(prepared.cleanupPending, true);
    assert.equal(fs.existsSync(oldBackup1), false, 'prunable backup before/after locked one must still be removed');
    assert.equal(fs.existsSync(oldBackup3), false, 'other prunable backup must still be removed');
    assert.equal(fs.existsSync(oldBackup2), true, 'locked backup remains until unlocked');
  }
});

test('R1 P2-3: regularFilesEqual returns false on missing rightPath (ENOENT) and mid-sync ancestor symlink TOCTOU is blocked', async t => {
  // 1. Direct unit checks for regularFilesEqual with missing rightPath (ENOENT) and equal/unequal files.
  {
    const { homeDir } = installerFixture(t);
    const left = path.join(homeDir, 'left.txt');
    const right = path.join(homeDir, 'right.txt');
    const missing = path.join(homeDir, 'does-not-exist.txt');
    fs.writeFileSync(left, 'same-bytes');
    assert.equal(regularFilesEqual(left, missing), false);
    fs.writeFileSync(right, 'same-bytes');
    assert.equal(regularFilesEqual(left, right), true);
    fs.writeFileSync(right, 'diff-bytes');
    assert.equal(regularFilesEqual(left, right), false);
  }

  // 2. Mid-sync ancestor symlink TOCTOU: swapping an ancestor dir to a symlink/junction before stale file unlink is refused.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const outsideDir = path.join(homeDir, 'outside-toctou-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'stale.mjs');
    fs.writeFileSync(outsideFile, 'export const mustSurvive = true;\n');

    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/toctou-dir/stale.mjs': 'export const stale = true;\n' },
    });

    let swapped = false;
    const toctouDir = path.join(agDestination, 'lib', 'toctou-dir');
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      const resolvedFrom = path.resolve(String(from));
      const resolvedTo = path.resolve(String(to));
      if (resolvedFrom === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (!swapped && resolvedTo.startsWith(path.resolve(agDestination) + path.sep)) {
        swapped = true;
        // Replace lib/toctou-dir with a symlink/junction to outsideDir mid-sync after collectRegularTree already ran!
        fs.rmSync(toctouDir, { recursive: true, force: true });
        fs.symlinkSync(outsideDir, toctouDir, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      /symbolic link/,
    );
    unhookRename();

    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'export const mustSurvive = true;\n', 'file inside symlinked ancestor target must never be unlinked');
  }
});

function installCaseSensitiveGuard(t, rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const origReaddir = fs.readdirSync.bind(fs);
  const verify = (targetPath, { throwIfNoEntry = true } = {}) => {
    const resolved = path.resolve(String(targetPath));
    const rel = path.relative(resolvedRoot, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
    const parts = rel.split(path.sep);
    let dir = resolvedRoot;
    for (const part of parts) {
      let entries;
      try { entries = origReaddir(dir); } catch { return true; }
      if (!entries.includes(part)) {
        if (!throwIfNoEntry) return false;
        throw Object.assign(new Error(`ENOENT: simulated case-sensitive miss for ${resolved}`), { code: 'ENOENT' });
      }
      dir = path.join(dir, part);
    }
    return true;
  };
  const unhookLstat = hookFs(t, 'lstatSync', original => (targetPath, opts) => {
    if (!verify(targetPath, { throwIfNoEntry: opts?.throwIfNoEntry !== false })) return undefined;
    return original(targetPath, opts);
  });
  const unhookUnlink = hookFs(t, 'unlinkSync', original => targetPath => {
    verify(targetPath);
    return original(targetPath);
  });
  const unhookRmdir = hookFs(t, 'rmdirSync', original => (targetPath, opts) => {
    verify(targetPath);
    return original(targetPath, opts);
  });
  return () => {
    unhookRmdir();
    unhookUnlink();
    unhookLstat();
  };
}

test('R2 P1-1: renameCaseChangedDirs remaps destTree.files and destTree.dirs so stale files and obsolete subdirs inside case-renamed dirs are cleaned on case-sensitive filesystems', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const agDestination = first.antigravityDestination;

  // Rename lib/providers/antigravity -> lib/providers/Antigravity, seed a stale file + obsolete nested dir inside it,
  // and omit binary.mjs from v1.0.0 so forward sync adds it and rollback must remove it using the remapped uppercase path.
  fs.renameSync(path.join(agDestination, 'lib', 'providers', 'antigravity'), path.join(agDestination, 'lib', 'providers', 'Antigravity'));
  seedPriorAntigravityRelease(agDestination, {
    version: '1.0.0',
    staleFiles: {
      'lib/providers/Antigravity/stale-in-case-dir.mjs': 'export const stale = true;\n',
      'lib/providers/Antigravity/obsolete-nested/old.mjs': 'export const old = true;\n',
    },
    removeFiles: ['lib/providers/Antigravity/binary.mjs'],
  });

  const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
    if (path.resolve(String(from)) === path.resolve(agDestination)) {
      throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
    }
    return original(from, to);
  });
  const unhookCaseGuard = installCaseSensitiveGuard(t, agDestination);

  // 1. Late --all failure triggers syncStageInPlace (Antigravity -> antigravity) then restoreStageInPlace (antigravity -> Antigravity).
  await assert.rejects(
    main(['--all'], {
      homeDir,
      env: {},
      log() {},
      execute(app, args) {
        if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure for case remap rollback');
        return '[]';
      },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    }),
    error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
  );
  assert.equal(fs.readdirSync(path.join(agDestination, 'lib', 'providers')).includes('Antigravity'), true);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'Antigravity', 'stale-in-case-dir.mjs')), true);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'Antigravity', 'obsolete-nested', 'old.mjs')), true);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'Antigravity', 'binary.mjs')), false, 'newly added file must be unlinked via remapped uppercase path during rollback');
  assert.equal(antigravityStageKind(agDestination), 'owned');

  // 2. Forward in-place upgrade under case-sensitive enforcement must remove stale file & obsolete nested subdir via remapped lowercase paths.
  const upgraded = await main(['--antigravity'], {
    homeDir,
    env: {},
    log() {},
    execute() { assert.fail('must not run CLIs'); },
    liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
  });
  unhookCaseGuard();
  unhookRename();

  assert.equal(upgraded.antigravityInPlaceReplaced, true);
  assert.equal(fs.readdirSync(path.join(agDestination, 'lib', 'providers')).includes('antigravity'), true);
  assert.equal(fs.readdirSync(path.join(agDestination, 'lib', 'providers')).includes('Antigravity'), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'antigravity', 'stale-in-case-dir.mjs')), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'antigravity', 'obsolete-nested')), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'lib', 'providers', 'antigravity', 'binary.mjs')), true);
  assert.equal(antigravityStageKind(agDestination), 'owned');
});

test('R2 P1-2: transient sharing errors on agTemporary rmSync are retried across staging finally, undoInPlace finally, and atomic rollback', async t => {
  // 1. Forward live-upgrade staging finally cleanup retries transient EBUSY on agTemporary.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let stageRmFailures = 0;
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && stageRmFailures < 2) {
        stageRmFailures++;
        throw Object.assign(new Error('transient Defender lock on agTemporary'), { code: stageRmFailures === 1 ? 'EBUSY' : 'EPERM' });
      }
      return original(target, opts);
    });

    const upgraded = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
    });
    unhookRm();
    unhookRename();

    assert.equal(stageRmFailures, 2, 'staging finally cleanup must have retried transient rmSync failures');
    assert.equal(upgraded.antigravityInPlaceReplaced, true);
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }

  // 2. undoInPlace finally cleanup retries transient EBUSY on agTemporary during rollback.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let inRollback = false;
    let undoStageRmFailures = 0;
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (inRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && undoStageRmFailures < 2) {
        undoStageRmFailures++;
        throw Object.assign(new Error('transient Defender lock on undo agTemporary'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') {
            inRollback = true;
            throw new Error('simulated claude failure for undoInPlace rmSync retry');
          }
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookRm();
    unhookRename();

    assert.equal(undoStageRmFailures, 2, 'undoInPlace finally cleanup must have retried transient rmSync failures');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }

  // 3. Atomic undoAgStage cleanup retries transient EACCES/EBUSY mid-deletion (after earlier files are already unlinked) and on root rmdirSync.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });

    let inRollback = false;
    let unlinkedEarlierInStage = 0;
    let sawPartialDeleteBeforeRetry = false;
    let atomicUndoUnlinkFailures = 0;
    let atomicUndoRmdirFailures = 0;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      const targetStr = String(target);
      if (inRollback && targetStr.includes(`.${PLUGIN_NAME}.stage-`)) {
        if (targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && atomicUndoUnlinkFailures < 2) {
          if (unlinkedEarlierInStage > 0) sawPartialDeleteBeforeRetry = true;
          atomicUndoUnlinkFailures++;
          throw Object.assign(new Error('transient lock on atomic undo agTemporary file'), { code: atomicUndoUnlinkFailures === 1 ? 'EACCES' : 'EBUSY' });
        }
        const result = original(target);
        unlinkedEarlierInStage++;
        return result;
      }
      return original(target);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (inRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && atomicUndoRmdirFailures < 1) {
        atomicUndoRmdirFailures++;
        throw Object.assign(new Error('transient lock on atomic undo agTemporary root'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') {
            inRollback = true;
            throw new Error('simulated claude failure for atomic undo cleanup retry');
          }
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookRmdir();
    unhookUnlink();

    assert.equal(sawPartialDeleteBeforeRetry, true, 'earlier files must have been unlinked before mid-tree sharing retry');
    assert.equal(atomicUndoUnlinkFailures, 2, 'atomic undoAgStage cleanup must have retried transient unlink failures');
    assert.equal(atomicUndoRmdirFailures, 1, 'atomic undoAgStage cleanup must have retried transient root rmdirSync failure');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.deepEqual(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }
});

test('R2 P1-3: Antigravity install lock is deferred past read-only preflights and empty created dirs are cleaned on preflight failure or rollback', async t => {
  // 1. Failed --claude --antigravity when claude --version fails never creates ~/.gemini or fools future --all.
  {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--claude', '--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute(app, argv) {
          if (app === 'claude' && argv[0] === '--version') throw new Error('claude CLI missing');
          return '[]';
        },
      }),
      /claude --version failed/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false, 'failed claude --version preflight must not create ~/.gemini');
    const allPrepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(allPrepared.antigravity, false, 'failed --claude --antigravity preflight must not fool future --all auto-detection');
  }

  // 2. Failed --claude --antigravity when Claude permission preview rejects (deny rule) never creates ~/.gemini.
  {
    const { homeDir } = installerFixture(t);
    const claudeDir = path.join(homeDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ permissions: { deny: ['mcp__plugin_multi-agent-bridge_multi-agent-bridge__send'] } }, null, 2) + '\n',
    );
    await assert.rejects(
      main(['--claude', '--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { return '[]'; },
      }),
      /permissions\.deny/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false, 'failed Claude permission preview must not create ~/.gemini');
  }

  // 3. Fresh --claude --antigravity failure during Claude CLI rolls back and removes newly created ~/.gemini, config, plugins, sidecars, and lock dir.
  {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--claude', '--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated fresh claude install failure');
          return '[]';
        },
      }),
      /claude plugin install failed/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'config')), false, 'rollback must remove newly created ~/.gemini/config');
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false, 'rollback must remove newly created empty ~/.gemini');
    const allPrepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(allPrepared.antigravity, false, 'rolled-back fresh --claude --antigravity must not fool future --all');
  }

  // 4. Preexisting ~/.gemini with unrelated file stays intact while newly created ~/.gemini/config is removed on rollback.
  {
    const { homeDir } = installerFixture(t);
    const geminiDir = path.join(homeDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    const keepFile = path.join(geminiDir, 'keep.txt');
    fs.writeFileSync(keepFile, 'preserve me\n');
    await assert.rejects(
      main(['--claude', '--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated rollback with preexisting .gemini');
          return '[]';
        },
      }),
      /claude plugin install failed/,
    );
    assert.equal(fs.existsSync(path.join(geminiDir, 'config')), false, 'newly created ~/.gemini/config must be removed');
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'preserve me\n', 'preexisting ~/.gemini contents must be preserved');
  }

  // 5. Interrupted Antigravity installer lock is still detected and reported after read-only preflights.
  {
    const { homeDir } = installerFixture(t);
    const agLockDir = path.join(homeDir, '.gemini', 'config', `.${PLUGIN_NAME}-install-lock`);
    fs.mkdirSync(agLockDir, { recursive: true });
    fs.writeFileSync(path.join(agLockDir, 'state.lock'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-ag' }));
    fs.writeFileSync(path.join(agLockDir, 'state.lock.recovery'), JSON.stringify({ pid: 2_147_483_647, token: 'dead-ag-rec' }));
    await assert.rejects(
      main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not invoke CLIs'); } }),
      error => error.message.includes(path.basename(agLockDir)) && !error.message.includes(homeDir) && /left by an installer that stopped/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(agLockDir, 'state.lock')), true, 'lock guard must never be auto-broken');
  }
});

test('R2 P2-4: removeStageInPlace unlinks manifests in reverse order first, then regular files, then .bridge-installed strictly last', async t => {
  // 1. Complete in-place removal order verification during fresh-install rollback under root directory EBUSY.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });
    const agDestination = path.join(agConfigDir, 'plugins', PLUGIN_NAME);

    const unlinkedRelPaths = [];
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('root agDestination rename EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => targetPath => {
      const resolved = path.resolve(String(targetPath));
      if (resolved.startsWith(path.resolve(agDestination) + path.sep)) {
        unlinkedRelPaths.push(path.relative(agDestination, resolved).split(path.sep).join('/'));
      }
      return original(targetPath);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated fresh rollback for unlink order');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookUnlink();
    unhookRename();

    const expectedManifestPrefix = [
      'package.json',
      'plugin.json',
      'mcp_config.json',
      'hooks.json',
      'config/mcp-source.json',
      'config/plugin-source.json',
    ];
    assert.deepEqual(
      unlinkedRelPaths.slice(0, expectedManifestPrefix.length),
      expectedManifestPrefix,
      `non-marker manifests must be unlinked first in reverse order (got: ${unlinkedRelPaths.slice(0, 10).join(', ')})`,
    );
    assert.ok(unlinkedRelPaths.length > expectedManifestPrefix.length + 1, 'regular runtime files must also be unlinked');
    assert.equal(unlinkedRelPaths.at(-1), '.bridge-installed', '.bridge-installed must be unlinked strictly last');
  }

  // 2. Mid-removal persistent lock on a regular file preserves .bridge-installed on disk.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });
    const agDestination = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
    const lockedFile = path.resolve(agDestination, 'scripts', 'mcp.mjs');

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('root agDestination rename EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => targetPath => {
      if (path.resolve(String(targetPath)) === lockedFile) {
        throw Object.assign(new Error('persistent unlink EBUSY'), { code: 'EBUSY' });
      }
      return original(targetPath);
    });

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated fresh rollback mid-unlink failure');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      /Rollback could not finish/,
    );
    unhookUnlink();
    unhookRename();

    assert.equal(fs.existsSync(path.join(agDestination, 'package.json')), false, 'manifests must already have been unlinked before regular files');
    assert.equal(fs.existsSync(path.join(agDestination, '.bridge-installed')), true, '.bridge-installed must remain on disk if regular file unlink fails');
  }
});

test('R2 P2-5: isMainModule matches Windows 8.3 short paths, \\\\?\\ device paths, and case differences while returning false on ENOENT/ENOTDIR', t => {
  const { homeDir } = installerFixture(t);
  const longDir = path.join(homeDir, 'Long Entry Point Folder');
  fs.mkdirSync(longDir, { recursive: true });
  const scriptFile = path.join(longDir, 'EntryScript.mjs');
  const otherFile = path.join(longDir, 'OtherScript.mjs');
  fs.writeFileSync(scriptFile, 'export const ok = true;\n');
  fs.writeFileSync(otherFile, 'export const ok = false;\n');
  const scriptUrl = new URL('EntryScript.mjs', `file:///${longDir.replace(/\\/g, '/')}/`).href;

  assert.equal(isMainModule(scriptUrl, ''), false);
  assert.equal(isMainModule(scriptUrl, undefined), false);
  assert.equal(isMainModule(scriptUrl, scriptFile), true);
  assert.equal(isMainModule(scriptUrl, otherFile), false);
  assert.equal(isMainModule(scriptUrl, path.join(longDir, 'does-not-exist.mjs')), false, 'ENOENT must return false');
  assert.equal(isMainModule(scriptUrl, path.join(scriptFile, 'not-a-dir.mjs')), false, 'ENOTDIR must return false');

  if (process.platform !== 'win32') return;

  // 1. Windows case-insensitivity (drive letter and path casing differences).
  assert.equal(isMainModule(scriptUrl, scriptFile.toLowerCase()), true);
  assert.equal(isMainModule(scriptUrl, scriptFile.toUpperCase()), true);

  // 2. Mixed \\?\ extended device prefix from realpathSync.native on only one side.
  {
    const origNative = fs.realpathSync.native;
    let calls = 0;
    try {
      fs.realpathSync.native = target => {
        const resolved = origNative(target);
        calls++;
        if (calls === 1) return resolved.startsWith('\\\\?\\') ? resolved : `\\\\?\\${resolved}`;
        return normalizeWindowsDevicePath(resolved).toLowerCase();
      };
      assert.equal(isMainModule(scriptUrl, scriptFile), true);
    } finally {
      fs.realpathSync.native = origNative;
    }
  }

  // 3. Windows 8.3 short path compared against long-path moduleUrl.
  const shortResult = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${scriptFile}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const shortPath = shortResult.status === 0 ? shortResult.stdout.trim() : '';
  if (shortPath && fs.existsSync(shortPath)) {
    assert.equal(isMainModule(scriptUrl, shortPath), true);
  }
});

test('R4 P1-1: discardRestoredBackup survives partial-deletion sharing retries and fails closed on tampering or ENOTEMPTY', async t => {
  // 1. Mid-deletion EBUSY/EPERM on a file and root rmdirSync inside discardRestoredBackup retries cleanly after earlier files were unlinked.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });

    const lockedTarget = path.resolve(agDestination, 'scripts', 'mcp.mjs');
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === lockedTarget) {
        throw Object.assign(new Error('persistent forward file EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let unlinkedEarlierInBackup = 0;
    let sawPartialBackupDelete = false;
    let backupUnlinkRetries = 0;
    let backupRmdirRetries = 0;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      const targetStr = String(target);
      if (targetStr.includes(`.${PLUGIN_NAME}.backup-`)) {
        if (targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && backupUnlinkRetries < 2) {
          if (unlinkedEarlierInBackup > 0) sawPartialBackupDelete = true;
          backupUnlinkRetries++;
          throw Object.assign(new Error('transient backup unlink lock'), { code: backupUnlinkRetries === 1 ? 'EBUSY' : 'EPERM' });
        }
        const result = original(target);
        unlinkedEarlierInBackup++;
        return result;
      }
      return original(target);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.backup-`) && backupRmdirRetries < 1) {
        backupRmdirRetries++;
        throw Object.assign(new Error('transient backup root rmdir lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      error => /scripts[\\/]mcp\.mjs/.test(error.message) && /restored/i.test(error.message) && !/cleanup could not finish/.test(error.message),
    );
    unhookRmdir();
    unhookUnlink();
    unhookRename();

    assert.equal(sawPartialBackupDelete, true, 'earlier backup files must be unlinked before mid-tree sharing retry');
    assert.equal(backupUnlinkRetries, 2);
    assert.equal(backupRmdirRetries, 1);
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`) || name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
    );
  }

  // 2. Concurrent edit during discardRestoredBackup retry AND concurrent file addition (ENOTEMPTY) preserve user files.
  for (const mode of ['edit-during-retry', 'added-file-enotempty']) {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });

    const lockedTarget = path.resolve(agDestination, 'scripts', 'mcp.mjs');
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === lockedTarget) {
        throw Object.assign(new Error('persistent forward file EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let preservedPath = null;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      const targetStr = String(target);
      if (targetStr.includes(`.${PLUGIN_NAME}.backup-`) && !preservedPath) {
        if (mode === 'edit-during-retry' && targetStr.endsWith(path.join('scripts', 'mcp.mjs'))) {
          preservedPath = targetStr;
          fs.writeFileSync(preservedPath, 'edited during backup retry');
          throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
        }
        if (mode === 'added-file-enotempty') {
          const backupName = targetStr.slice(targetStr.indexOf(`.${PLUGIN_NAME}.backup-`)).split(path.sep)[0];
          preservedPath = path.join(agConfigDir, backupName, 'user-added.txt');
          fs.writeFileSync(preservedPath, 'keep new file');
        }
      }
      return original(target);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      /restored/i,
    );
    unhookUnlink();
    unhookRename();

    assert.ok(preservedPath && fs.existsSync(preservedPath), `${mode}: concurrent change inside backup must be preserved`);
    assert.equal(
      fs.readFileSync(preservedPath, 'utf8'),
      mode === 'edit-during-retry' ? 'edited during backup retry' : 'keep new file',
    );
  }
});

test('R4 P1-2: locked vacant directory publish tracks pre-existing empty subdirs for collision, case-rename, pruning, rollback cleanup, and TOCTOU file rejection', async t => {
  // 1. Pre-existing empty subdirs surviving removeVacantDirectory are resolved for file collision, case-rename, and obsolete pruning.
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const collidingDir = path.join(agDestination, 'README.md');
    const casedLibDir = path.join(agDestination, 'Lib');
    const obsoleteEmptyDir = path.join(agDestination, 'obsolete-empty-sub');
    fs.mkdirSync(collidingDir, { recursive: true });
    fs.mkdirSync(casedLibDir, { recursive: true });
    fs.mkdirSync(obsoleteEmptyDir, { recursive: true });

    let vacantPhase = true;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(agDestination)) {
        throw Object.assign(new Error('root vacant dir EBUSY'), { code: 'EBUSY' });
      }
      if (vacantPhase && resolved.startsWith(path.resolve(agDestination) + path.sep)) {
        // Hold subdirs locked during removeVacantDirectory, then release before inPlace.publish() runs.
        vacantPhase = false;
        throw Object.assign(new Error('transient vacant subdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    const installed = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 100 },
    });
    unhookRmdir();

    assert.equal(installed.antigravityInPlaceReplaced, true);
    assert.equal(fs.lstatSync(path.join(agDestination, 'README.md')).isFile(), true, 'colliding empty subdir must be replaced by regular README.md');
    assert.equal(fs.existsSync(obsoleteEmptyDir), false, 'pre-existing obsolete empty subdir must be pruned');
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.equal(fs.readdirSync(agDestination).includes('lib'), true, 'case-differing Lib/ must be renamed to lib/');
    }
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }

  // 2. Rollback cleanup removes pre-existing empty subdirs on mid-publish failure.
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const preExistingEmpty = path.join(agDestination, 'preexisting-empty');
    fs.mkdirSync(preExistingEmpty, { recursive: true });

    let releaseSubdir = false;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(agDestination)) {
        throw Object.assign(new Error('root vacant dir EBUSY'), { code: 'EBUSY' });
      }
      if (!releaseSubdir && resolved === path.resolve(preExistingEmpty)) {
        releaseSubdir = true;
        throw Object.assign(new Error('vacant subdir locked during initial remove'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(agDestination, 'scripts', 'mcp.mjs')) {
        throw Object.assign(new Error('locked mcp.mjs during fresh publish'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /Partial installation.*was removed/,
    );
    unhookRename();
    unhookRmdir();

    assert.equal(fs.existsSync(preExistingEmpty), false, 'rollback cleanup must remove tracked pre-existing empty subdirs');
  }

  // 3. TOCTOU concurrent file created right after removeVacantDirectory returns and before inPlace.publish() starts is rejected before writing any staged files.
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    fs.mkdirSync(agDestination, { recursive: true });
    const concurrentFile = path.join(agDestination, 'concurrent.txt');

    let sawVacantRmdirBusy = false;
    let injected = false;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(agDestination)) {
        sawVacantRmdirBusy = true;
        throw Object.assign(new Error('root vacant dir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      const result = original(target, opts);
      if (sawVacantRmdirBusy && !injected && path.resolve(String(target)) === path.resolve(agDestination)) {
        injected = true;
        // Write concurrent file right after removeVacantDirectory's post-EBUSY vacancy check succeeds,
        // before inPlace.publish() calls collectRegularTree(destination).
        fs.writeFileSync(concurrentFile, 'created before publish');
      }
      return result;
    });
    const writtenTargets = [];
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(to)).startsWith(path.resolve(agDestination) + path.sep)) {
        writtenTargets.push(to);
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /The stage changed during the update/.test(error.message),
    );
    unhookRename();
    unhookReaddir();
    unhookRmdir();

    assert.equal(injected, true, 'TOCTOU file must have been injected right before publish()');
    assert.deepEqual(writtenTargets, [], 'must reject TOCTOU file before writing any staged file');
    assert.equal(fs.readFileSync(concurrentFile, 'utf8'), 'created before publish');
  }
});

test('R4 P2-3: inPlacePublisher removes .restore-* scratchDir, retries cleanup after failed publish cleanup, and never silently discards backup failure while .stage-* remains', async t => {
  // 1. Transient cleanup() failure at end of publish() cleans up .restore-* and retries .stage-* cleanup cleanly with zero leaks.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });

    let stageRmCalls = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        stageRmCalls++;
        if (stageRmCalls === 1) {
          throw Object.assign(new Error('transient end-of-publish cleanup lock'), { code: 'EBUSY' });
        }
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /EBUSY.*restored/i,
    );
    unhookRm();
    unhookRename();

    assert.equal(stageRmCalls, 2, 'cleanup() must retry after first removeTemporaryStage failure');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'zero .stage-* or .backup-* entries may leak after transient publish cleanup failure',
    );
  }

  // 2. Failed inPlace.restore() removes .restore-* scratchDir inside preserved .stage-*.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior\n', 'lib/bridge-service.mjs': '// prior\n' },
    });

    let failedForward = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      const resolvedFrom = path.resolve(String(from));
      const resolvedTo = path.resolve(String(to));
      if (resolvedFrom === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (resolvedTo === path.resolve(agDestination, 'scripts', 'mcp.mjs')) {
        failedForward = true;
        throw Object.assign(new Error('forward file EBUSY'), { code: 'EBUSY' });
      }
      if (failedForward && resolvedTo === path.resolve(agDestination, 'lib', 'bridge-service.mjs')) {
        throw Object.assign(new Error('restore file EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /Rollback could not finish/,
    );
    unhookRename();

    const stages = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`));
    assert.equal(stages.length, 1);
    const restoreLeaks = fs.readdirSync(path.join(agConfigDir, stages[0])).filter(name => name.startsWith('.restore-'));
    assert.deepEqual(restoreLeaks, [], 'restore() finally must clean up .restore-* even when restore fails');
  }

  // 3. When BOTH .stage-* cleanup AND discardRestoredBackup fail, error is reported (never silently wedging future installs).
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior\n' },
    });

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        throw Object.assign(new Error('persistent .stage-* lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      if (String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('persistent .backup-* lock'), { code: 'EBUSY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /rollback cleanup could not finish/i.test(error.message) &&
        error.message.includes(`.${PLUGIN_NAME}.stage-`) &&
        error.message.includes(`.${PLUGIN_NAME}.backup-`) &&
        !error.message.includes(homeDir),
    );
    unhookUnlink();
    unhookRm();
    unhookRename();

    const stages = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`));
    assert.equal(stages.length, 1);
    assert.deepEqual(
      fs.readdirSync(path.join(agConfigDir, stages[0])).filter(name => name.startsWith('.restore-')),
      [],
      '.restore-* scratchDir must be removed even when .stage-* remains locked',
    );
  }
});

test('R4 P2-4: Antigravity upgrade logs the actual ~/.gemini/config/<backup> path rather than nonexistent plugins/<backup>', async t => {
  const { homeDir } = installerFixture(t);
  await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const logs = [];
  const upgraded = await main(['--antigravity'], {
    homeDir,
    env: {},
    log: line => logs.push(line),
    execute() { assert.fail('must not run CLIs'); },
  });
  assert.ok(upgraded.antigravityBackupDirectory);
  const backupName = path.basename(upgraded.antigravityBackupDirectory);
  assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'config', backupName)), true);
  assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'config', 'plugins', backupName)), false);
  const output = logs.join('\n');
  assert.ok(
    output.includes(`Previous Antigravity plugin files: ~/.gemini/config/${backupName}`),
    `expected ~/.gemini/config/${backupName} in logs, got:\n${output}`,
  );
  assert.equal(
    output.includes(`~/.gemini/config/plugins/${backupName}`),
    false,
    'must never log nonexistent ~/.gemini/config/plugins/<backup>',
  );
});

test('R4: releaseOwnCwd does not chdir work/unrelated-subdir under pluginRoot while releasing hooks/ and sidecars/...', { skip: process.platform !== 'win32' }, t => {
  const { homeDir } = installerFixture(t);
  const pluginDir = path.join(homeDir, 'plugin-root');
  const workSubdir = path.join(pluginDir, 'work', 'unrelated-subdir');
  const hooksDir = path.join(pluginDir, 'hooks');
  const sidecarDir = path.join(pluginDir, 'sidecars', 'multi-agent-bridge-host');
  for (const dir of [path.join(pluginDir, 'scripts'), workSubdir, hooksDir, sidecarDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const moduleUrl = pathToFileURL(path.join(pluginDir, 'scripts', 'mcp.mjs')).href;
  const expectedDriveRoot = path.parse(fs.realpathSync.native(pluginDir)).root.toLowerCase();
  const saved = process.cwd();
  try {
    process.chdir(workSubdir);
    releaseOwnCwd(moduleUrl);
    assert.equal(
      fs.realpathSync.native(process.cwd()).toLowerCase(),
      fs.realpathSync.native(workSubdir).toLowerCase(),
      'work/unrelated-subdir under pluginRoot must NOT be chdir-ed',
    );

    process.chdir(hooksDir);
    releaseOwnCwd(moduleUrl);
    assert.equal(process.cwd().toLowerCase(), expectedDriveRoot, 'hooks/ under pluginRoot MUST be chdir-ed to drive root');

    process.chdir(sidecarDir);
    releaseOwnCwd(moduleUrl);
    assert.equal(process.cwd().toLowerCase(), expectedDriveRoot, 'sidecars/... under pluginRoot MUST be chdir-ed to drive root');
  } finally {
    process.chdir(saved);
  }
});

test('R5 P1-1: Antigravity inPlacePublisher before-sync failure and vacant-dir TOCTOU leave zero leaks and preserve destination', async t => {
  // 1a. Transient EBUSY inside readStageTree(backupDirectory) during inPlace.publish() retries and succeeds cleanly.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let readHits = 0;
    const unhookRead = hookFs(t, 'readFileSync', original => (target, opts) => {
      const targetStr = String(target);
      if (targetStr.includes(`.${PLUGIN_NAME}.backup-`) && targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && readHits < 1) {
        readHits++;
        throw Object.assign(new Error('transient backup read lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    const upgraded = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
    });
    unhookRead();
    unhookRename();

    assert.equal(readHits, 1, 'readStageTree(backupDirectory) must retry on transient sharing lock');
    assert.equal(upgraded.antigravityInPlaceReplaced, true);
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }

  // 1b. Persistent readStageTree(backupDirectory) failure before syncStageInPlace starts verifies destination without mutating it or leaking .stage-*/.backup-*.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });

    const mutatedTargets = [];
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)).startsWith(path.resolve(agDestination) + path.sep)) {
        mutatedTargets.push(to);
      }
      return original(from, to);
    });
    let failBackupReadOnce = true;
    const unhookRead = hookFs(t, 'readFileSync', original => (target, opts) => {
      const targetStr = String(target);
      if (failBackupReadOnce && targetStr.includes(`.${PLUGIN_NAME}.backup-`) && targetStr.endsWith(path.join('scripts', 'mcp.mjs'))) {
        failBackupReadOnce = false;
        throw Object.assign(new Error('backup read EBUSY before sync'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /EBUSY/.test(error.message) &&
        !/stage changed/i.test(error.message) &&
        !/Rollback could not finish/i.test(error.message) &&
        !/rollback cleanup could not finish/i.test(error.message),
    );
    unhookRead();
    unhookRename();

    assert.equal(failBackupReadOnce, false);
    assert.deepEqual(mutatedTargets, [], 'restore() before syncStageInPlace started must not mutate destination');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(agDestination, 'scripts', 'mcp.mjs'), 'utf8'), '// prior 1.0.0\n');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'zero .stage-* or .backup-* entries may leak when publish fails before syncStageInPlace',
    );

    // Subsequent install must succeed cleanly (not wedged).
    const recovered = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(antigravityStageKind(recovered.antigravityDestination), 'owned');
  }

  // 2. Vacant-dir TOCTOU concurrent file leaves zero .stage-* leaks, does not rmdir user's dir, and emits no misleading "Cleanup could not finish".
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const agDestination = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
    fs.mkdirSync(agDestination, { recursive: true });
    const concurrentFile = path.join(agDestination, 'concurrent.txt');

    let sawVacantRmdirBusy = false;
    let injected = false;
    let rmdirCallsAfterInject = 0;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(agDestination)) {
        if (injected) rmdirCallsAfterInject++;
        sawVacantRmdirBusy = true;
        throw Object.assign(new Error('root vacant dir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      const result = original(target, opts);
      if (sawVacantRmdirBusy && !injected && path.resolve(String(target)) === path.resolve(agDestination)) {
        injected = true;
        fs.writeFileSync(concurrentFile, 'created right before publish');
      }
      return result;
    });
    const writtenTargets = [];
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(to)).startsWith(path.resolve(agDestination) + path.sep)) {
        writtenTargets.push(to);
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /The stage changed during the update/.test(error.message) &&
        /No files were written/.test(error.message) &&
        !/Cleanup could not finish/i.test(error.message),
    );
    unhookRename();
    unhookReaddir();
    unhookRmdir();

    assert.equal(injected, true);
    assert.equal(rmdirCallsAfterInject, 0, 'remove() before syncStageInPlace started must not call rmdirSync on destination');
    assert.deepEqual(writtenTargets, []);
    assert.equal(fs.readFileSync(concurrentFile, 'utf8'), 'created right before publish');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'zero .stage-* entries may leak on vacant-dir TOCTOU rejection',
    );
  }
});

test('R5 P1-2: Antigravity undoInPlace runs discardRestoredBackup when removeTemporaryStage fails and reports both basenames when both fail', async t => {
  // 1. removeTemporaryStage fails during late undoInPlace -> discardRestoredBackup still removes .backup-* so future installs are NOT wedged.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const sidecarPath = first.antigravitySidecarPath;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });
    fs.writeFileSync(sidecarPath, '{"stale":true}\n');

    let inSidecarRollback = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inSidecarRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EACCES'), { code: 'EACCES' });
      }
      return original(from, to);
    });
    let undoStageRmBlocked = 0;
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (inSidecarRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        undoStageRmBlocked++;
        throw Object.assign(new Error('persistent undoInPlace .stage-* lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /EACCES/.test(error.message) && !/Rollback could not finish/i.test(error.message),
    );
    unhookRm();
    unhookRename();

    assert.ok(undoStageRmBlocked >= 1, 'undoInPlace removeTemporaryStage failure must have been exercised');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'discardRestoredBackup must still remove .backup-* when removeTemporaryStage fails during undoInPlace',
    );
    assert.equal(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)).length,
      1,
    );

    // Future install must NOT be wedged by the lone leftover empty .stage-*.
    const retried = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(antigravityStageKind(retried.antigravityDestination), 'owned');
  }

  // 2. BOTH removeTemporaryStage AND discardRestoredBackup fail during undoInPlace -> actionable error naming both basenames without homeDir leakage.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const sidecarPath = first.antigravitySidecarPath;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      extraEdits: { 'scripts/mcp.mjs': '// prior 1.0.0\n' },
    });
    fs.writeFileSync(sidecarPath, '{"stale":true}\n');

    let inSidecarRollback = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('persistent dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inSidecarRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EACCES'), { code: 'EACCES' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, opts) => {
      if (inSidecarRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        throw Object.assign(new Error('persistent undoInPlace .stage-* lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      if (inSidecarRollback && String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('persistent undoInPlace .backup-* lock'), { code: 'EBUSY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /Rollback could not finish/.test(error.message) &&
        /rollback cleanup could not finish/i.test(error.message) &&
        error.message.includes(`.${PLUGIN_NAME}.stage-`) &&
        error.message.includes(`.${PLUGIN_NAME}.backup-`) &&
        !error.message.includes(homeDir),
    );
    unhookUnlink();
    unhookRm();
    unhookRename();

    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)).length, 1);
    assert.equal(fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)).length, 1);
  }
});

test('R5 P2-1: Antigravity pins valid MULTI_AGENT_BRIDGE_LOG (case-normalized) and fails closed preflight on invalid values', async t => {
  for (const [input, expected] of [['debug', 'debug'], ['  INFO,STDERR  ', 'info,stderr'], ['Off', 'off']]) {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--antigravity'], {
      homeDir,
      env: { MULTI_AGENT_BRIDGE_LOG: input },
      log() {},
      execute() { assert.fail('must not run CLIs'); },
    });
    const sourceMcp = readJson(path.join(prepared.antigravityDestination, 'config', 'mcp-source.json'));
    const agMcp = readJson(path.join(prepared.antigravityDestination, 'mcp_config.json'));
    assert.equal(sourceMcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, expected);
    assert.equal(agMcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, expected);
  }

  for (const invalid of ['verbose', 'debug,stdout', 'debug, stderr', '   ', 'debug\n', '${MULTI_AGENT_BRIDGE_LOG}']) {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: { MULTI_AGENT_BRIDGE_LOG: invalid },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
      }),
      /MULTI_AGENT_BRIDGE_LOG/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false, `invalid ${JSON.stringify(invalid)} must fail preflight before creating ~/.gemini`);
  }
});

test('R5 P2-2: Antigravity backup pruning uses removeVerifiedTree and preserves concurrent edit or added file during sharing retry', async t => {
  for (const mode of ['edit-during-retry', 'added-file-enotempty']) {
    const { homeDir } = installerFixture(t);
    await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const second = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const olderBackup = second.antigravityBackupDirectory;
    assert.ok(olderBackup && fs.existsSync(olderBackup));

    let preservedPath = null;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      const resolved = path.resolve(String(target));
      if (!preservedPath && resolved.startsWith(path.resolve(olderBackup) + path.sep)) {
        if (mode === 'edit-during-retry' && resolved === path.resolve(olderBackup, 'scripts', 'mcp.mjs')) {
          preservedPath = resolved;
          fs.writeFileSync(preservedPath, 'edited during ag backup prune retry');
          throw Object.assign(new Error('transient lock during ag backup prune'), { code: 'EBUSY' });
        }
        if (mode === 'added-file-enotempty') {
          preservedPath = path.join(olderBackup, 'user-added.txt');
          fs.writeFileSync(preservedPath, 'added during ag backup prune');
        }
      }
      return original(target);
    });

    const third = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true },
    });
    unhookUnlink();

    assert.equal(third.cleanupPending, true, `${mode}: pruning conflict must set cleanupPending`);
    assert.ok(preservedPath && fs.existsSync(preservedPath), `${mode}: concurrent user change in pruned Antigravity backup must be preserved`);
    assert.equal(
      fs.readFileSync(preservedPath, 'utf8'),
      mode === 'edit-during-retry' ? 'edited during ag backup prune retry' : 'added during ag backup prune',
    );
  }
});

test('R7 Item 1 & Item 6: Antigravity stage omits scripts/install.mjs and scripts/manifests.mjs, upgrades legacy 1-line v2 stages containing them, and enforces private POSIX modes', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const agDestination = first.antigravityDestination;

  // 1. Fresh stage excludes orphaned installer/manifest scripts.
  assert.equal(fs.existsSync(path.join(agDestination, 'scripts', 'install.mjs')), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'scripts', 'manifests.mjs')), false);
  const markerText = fs.readFileSync(path.join(agDestination, '.bridge-installed'), 'utf8');
  assert.doesNotMatch(markerText, /scripts\/install\.mjs/);
  assert.doesNotMatch(markerText, /scripts\/manifests\.mjs/);

  if (process.platform !== 'win32') {
    const assertTreePrivate = dir => {
      assert.equal(fs.statSync(dir).mode & 0o077, 0, `expected private mode on ${dir}`);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) assertTreePrivate(full);
        else assert.equal(fs.statSync(full).mode & 0o077, 0, `expected private mode on ${full}`);
      }
    };
    assertTreePrivate(agDestination);
  }

  // 2. Legacy 1-line v2 stage that still shipped scripts/install.mjs & scripts/manifests.mjs is recognized as owned and upgraded cleanly.
  fs.writeFileSync(path.join(agDestination, 'scripts', 'install.mjs'), '// legacy v2 install.mjs\n');
  fs.writeFileSync(path.join(agDestination, 'scripts', 'manifests.mjs'), '// legacy v2 manifests.mjs\n');
  fs.writeFileSync(path.join(agDestination, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
  assert.equal(antigravityStageKind(agDestination), 'owned');

  const upgraded = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  assert.equal(antigravityStageKind(agDestination), 'owned');
  assert.equal(fs.existsSync(path.join(agDestination, 'scripts', 'install.mjs')), false);
  assert.equal(fs.existsSync(path.join(agDestination, 'scripts', 'manifests.mjs')), false);
  assert.ok(upgraded.antigravityBackupDirectory && fs.existsSync(path.join(upgraded.antigravityBackupDirectory, 'scripts', 'install.mjs')));
});

test('R7 Item 7: concurrent first-time --antigravity install that fails before entering lock never deletes agLockDir or ~/.gemini/config', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  const agLockDir = path.join(agConfigDir, `.${PLUGIN_NAME}-install-lock`);
  const lockFile = path.join(agLockDir, 'state.lock');
  assert.equal(fs.existsSync(agConfigDir), false);

  // Simulate another installer winning the first-time race right after agConfigDirExisted=false is observed:
  // it creates agLockDir and holds state.lock long enough to trigger state_busy, then releases state.lock
  // right before this installer unwinds so agLockDir is empty when catch runs.
  let raceInjected = false;
  let clockOffset = 0;
  const rmdirCalls = [];
  const origExists = fs.existsSync;
  const origMkdir = fs.mkdirSync;
  const origRmdir = fs.rmdirSync;
  const origNow = performance.now.bind(performance);

  hookFs(t, 'mkdirSync', original => (target, opts) => {
    if (!raceInjected && path.resolve(String(target)) === path.resolve(agLockDir)) {
      raceInjected = true;
      origMkdir(agLockDir, { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'competing-ag-installer', createdAt: Date.now() }));
      clockOffset = 30_000;
    }
    return original(target, opts);
  });
  t.mock.method(performance, 'now', () => origNow() + clockOffset);
  hookFs(t, 'rmdirSync', original => (target, opts) => {
    rmdirCalls.push(path.resolve(String(target)));
    return original(target, opts);
  });
  // Release state.lock as soon as lock contention throws so agLockDir would be removable if catch erroneously ran rmdirSync.
  let lockReleased = false;
  hookFs(t, 'existsSync', original => target => original(target));
  const origReadFile = fs.readFileSync;
  hookFs(t, 'readFileSync', original => (target, ...args) => {
    const res = original(target, ...args);
    if (raceInjected && !lockReleased && path.resolve(String(target)) === path.resolve(lockFile)) {
      lockReleased = true;
      try { fs.unlinkSync(lockFile); } catch {}
    }
    return res;
  });

  await assert.rejects(
    main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
    /Another bridge installer holds the lock/,
  );

  assert.equal(raceInjected, true);
  assert.equal(rmdirCalls.includes(path.resolve(agLockDir)), false, 'must never rmdir agLockDir when !enteredLock');
  assert.equal(rmdirCalls.includes(path.resolve(agConfigDir)), false, 'must never rmdir agConfigDir when !enteredLock');
  assert.equal(origExists(agLockDir), true, 'competing installer lock directory must remain intact');
  assert.equal(origExists(agConfigDir), true, '~/.gemini/config created by competing installer must remain intact');
  assert.equal(typeof origReadFile, 'function');
});

test('R8 C10 P1-2: legacy 1-line v2 Antigravity backup holding LEGACY_V2_RETIRED_FILES is never auto-pruned', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const agDestination = first.antigravityDestination;

  // Create an older legacy 1-line v2 backup whose current runtime files all match the staged output,
  // PLUS an edited retired file from LEGACY_V2_RETIRED_FILES (scripts/install.mjs).
  const legacyBackupWithRetired = path.join(agConfigDir, `.${PLUGIN_NAME}.backup-20200101000000001-11111111-1111-4111-8111-111111111111`);
  const legacyBackupClean = path.join(agConfigDir, `.${PLUGIN_NAME}.backup-20200101000000002-22222222-2222-4222-8222-222222222222`);
  const copyDir = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const from = path.join(src, entry.name);
      const to = path.join(dst, entry.name);
      if (entry.isDirectory()) copyDir(from, to);
      else fs.copyFileSync(from, to);
    }
  };
  copyDir(agDestination, legacyBackupWithRetired);
  fs.writeFileSync(path.join(legacyBackupWithRetired, 'scripts', 'install.mjs'), '// user-edited retired file\n');
  fs.writeFileSync(path.join(legacyBackupWithRetired, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
  assert.equal(antigravityStageKind(legacyBackupWithRetired, { allowEmptySubdirs: false }), 'owned');

  copyDir(agDestination, legacyBackupClean);
  fs.writeFileSync(path.join(legacyBackupClean, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
  assert.equal(antigravityStageKind(legacyBackupClean, { allowEmptySubdirs: false }), 'owned');

  // Re-install creates a newer backup and runs pruneAntigravityBackups.
  const second = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  assert.ok(second.antigravityBackupDirectory && fs.existsSync(second.antigravityBackupDirectory));
  assert.equal(fs.existsSync(legacyBackupWithRetired), true, 'legacy v2 backup with uncompared LEGACY_V2_RETIRED_FILES must NOT be auto-pruned');
  assert.equal(fs.readFileSync(path.join(legacyBackupWithRetired, 'scripts', 'install.mjs'), 'utf8'), '// user-edited retired file\n');
  assert.equal(fs.existsSync(legacyBackupClean), false, 'clean legacy v2 backup with exact matching runtime file count may still be pruned');
});

test('R8 C10 P2-5: POSIX in-place sync tightens destination, existing subdirectories, and unchanged files via O_NOFOLLOW + fchmodSync and checks stage files first', { skip: process.platform === 'win32' }, async t => {
  // 1. Widened permissions on destination, existing subdirs (including unchanged-only dirs), and unchanged files are tightened via fchmodSync.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const assetsDir = path.join(agDestination, 'assets');
    const unchangedFile = path.join(assetsDir, 'bridge.svg');
    const execUnchangedFile = path.join(agDestination, 'scripts', 'mcp.mjs');

    fs.chmodSync(agDestination, 0o755);
    fs.chmodSync(assetsDir, 0o755);
    fs.chmodSync(unchangedFile, 0o644);
    fs.chmodSync(execUnchangedFile, 0o755);

    const openCalls = [];
    const fchmodCalls = [];
    const chmodCalls = [];
    hookFs(t, 'openSync', original => (file, flags, ...rest) => {
      openCalls.push({ file: path.resolve(String(file)), flags });
      return original(file, flags, ...rest);
    });
    hookFs(t, 'fchmodSync', original => (fd, mode) => {
      fchmodCalls.push(mode);
      return original(fd, mode);
    });
    hookFs(t, 'chmodSync', original => (file, mode) => {
      chmodCalls.push({ file: path.resolve(String(file)), mode });
      return original(file, mode);
    });
    hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('forced in-place sync for POSIX tightening test'), { code: 'EPERM' });
      }
      return original(from, to);
    });

    const second = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 25, fileTimeoutMs: 500 },
    });
    assert.equal(second.antigravityInPlaceReplaced, true);
    assert.equal(fs.statSync(agDestination).mode & 0o077, 0, 'destination 0o077 bits must be stripped');
    assert.equal(fs.statSync(assetsDir).mode & 0o077, 0, 'existing subdir 0o077 bits must be stripped');
    assert.equal(fs.statSync(unchangedFile).mode & 0o777, 0o600, 'unchanged non-exec file must be tightened to 0o600');
    assert.equal(fs.statSync(execUnchangedFile).mode & 0o777, 0o700, 'unchanged executable file must keep owner execute bit at 0o700');

    const nofollow = fs.constants.O_NOFOLLOW ?? 0;
    const nonblock = fs.constants.O_NONBLOCK ?? 0;
    for (const target of [agDestination, assetsDir, unchangedFile, execUnchangedFile]) {
      const resolved = path.resolve(target);
      const isFileTarget = target === unchangedFile || target === execUnchangedFile;
      assert.ok(
        openCalls.some(call => call.file === resolved && (call.flags & nofollow) === nofollow && (!isFileTarget || (call.flags & nonblock) === nonblock)),
        `expected O_NOFOLLOW${isFileTarget ? ' | O_NONBLOCK' : ''} openSync on ${target}`,
      );
      assert.equal(
        chmodCalls.some(call => call.file === resolved),
        false,
        `must not use path-based chmodSync on ${target}`,
      );
    }
    assert.ok(fchmodCalls.includes(0o700) && fchmodCalls.includes(0o600));
  }

  // 2. Concurrent edit to an unchanged file before POSIX tightening is caught by checkStageFile (and fails cleanly with lockedPath context).
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const unchangedFile = path.join(agDestination, 'assets', 'bridge.svg');
    fs.chmodSync(unchangedFile, 0o644);

    let tampered = false;
    hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('forced in-place sync for checkStageFile test'), { code: 'EPERM' });
      }
      return original(from, to);
    });
    const origLstat = fs.lstatSync;
    hookFs(t, 'lstatSync', original => (file, ...rest) => {
      if (!tampered && path.resolve(String(file)) === path.resolve(unchangedFile) && rest[0]?.throwIfNoEntry === false) {
        tampered = true;
        fs.writeFileSync(unchangedFile, '<svg>concurrently edited</svg>\n');
      }
      return original(file, ...rest);
    });
    assert.equal(typeof origLstat, 'function');

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 25, fileTimeoutMs: 500 },
      }),
      /Could not update assets\/bridge\.svg in place.*stage changed/,
    );
    assert.equal(tampered, true);
    assert.equal(fs.readFileSync(unchangedFile, 'utf8'), '<svg>concurrently edited</svg>\n');
    assert.equal(fs.statSync(unchangedFile).mode & 0o777, 0o644, 'concurrently edited file must not be chmodded');
  }
});

test('R9 C10 P1-2: undoSidecar retries unlink/rmdir, recreates backup ownership marker on persistent rmdir failure so reinstalls never wedge', async t => {
  // 1. Transient EBUSY on sidecarPath unlink, backup marker unlink, and backup dir rmdir all retry and clean up cleanly.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 500 },
    });
    const sidecarPath = prepared.antigravitySidecarPath;
    const sidecarBackupDir = path.join(path.dirname(sidecarPath), '.multi-agent-bridge-backups');
    const backupMarkerPath = path.join(sidecarBackupDir, '.bridge-installed');
    assert.equal(fs.existsSync(sidecarPath), true);
    assert.equal(fs.existsSync(backupMarkerPath), true);

    let sidecarUnlinkAttempts = 0;
    let markerUnlinkAttempts = 0;
    let backupDirRmdirAttempts = 0;
    const unhookUnlink = hookFs(t, 'unlinkSync', original => target => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(sidecarPath)) {
        sidecarUnlinkAttempts++;
        if (sidecarUnlinkAttempts === 1) throw Object.assign(new Error('transient sidecar unlink EBUSY'), { code: 'EBUSY' });
      } else if (resolved === path.resolve(backupMarkerPath)) {
        markerUnlinkAttempts++;
        if (markerUnlinkAttempts === 1) throw Object.assign(new Error('transient marker unlink EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        backupDirRmdirAttempts++;
        if (backupDirRmdirAttempts === 1) throw Object.assign(new Error('transient backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    prepared.undo();
    unhookUnlink();
    unhookRmdir();

    assert.equal(sidecarUnlinkAttempts, 2, 'undoSidecar must retry transient EBUSY on sidecar.json unlink');
    assert.equal(markerUnlinkAttempts, 2, 'removeInstallerBackupDirIfEmpty must retry transient EBUSY on marker unlink');
    assert.equal(backupDirRmdirAttempts, 2, 'removeInstallerBackupDirIfEmpty must retry transient EBUSY on backupDir rmdir');
    assert.equal(fs.existsSync(sidecarPath), false);
    assert.equal(fs.existsSync(sidecarBackupDir), false);
  }

  // 2. Persistent EBUSY on rmdirSync(sidecarBackupDir) recreates .bridge-installed so future installs are never wedged.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 60 },
    });
    const sidecarPath = prepared.antigravitySidecarPath;
    const sidecarBackupDir = path.join(path.dirname(sidecarPath), '.multi-agent-bridge-backups');
    const backupMarkerPath = path.join(sidecarBackupDir, '.bridge-installed');
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        throw Object.assign(new Error('persistent backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    assert.throws(() => prepared.undo(), err => err?.code === 'EBUSY');
    unhookRmdir();

    assert.equal(fs.existsSync(sidecarBackupDir), true);
    assert.equal(fs.readFileSync(backupMarkerPath, 'utf8'), 'multi-agent-bridge installer v2\n', 'ownership marker must be recreated after failed rmdir');

    // Reinstall must succeed instead of failing with "The backup directory is not installer-owned".
    const reinstalled = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(fs.existsSync(reinstalled.antigravitySidecarPath), true);
  }
});

test('R9 C10 P1-3: live in-place snapshot, final verifyStageFiles, and restore copyPrivateFile retry transient sharing locks and clean partial copies', async t => {
  // 1. Live in-place publish retries transient EBUSY in snapshotDirectory (readdirSync, copyPrivateFile with partial dst cleanup) and final verifyStageFiles.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const altStateDir = path.join(homeDir, 'alt-state-publish');

    let inPlaceTriggered = false;
    let snapshotReaddirFaults = 0;
    let snapshotCopyFaults = 0;
    let finalVerifyReadFaults = 0;
    let markerMovedToDest = false;

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        inPlaceTriggered = true;
        throw Object.assign(new Error('forced in-place upgrade'), { code: 'EBUSY' });
      }
      const result = original(from, to);
      if (path.resolve(String(to)) === path.resolve(path.join(agDestination, '.bridge-installed'))) {
        markerMovedToDest = true;
      }
      return result;
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (dir, ...args) => {
      if (inPlaceTriggered && snapshotReaddirFaults === 0 && path.resolve(String(dir)) === path.resolve(agDestination) && args.length === 0) {
        snapshotReaddirFaults++;
        throw Object.assign(new Error('transient snapshot readdir EBUSY'), { code: 'EBUSY' });
      }
      return original(dir, ...args);
    });
    const unhookCopy = hookFs(t, 'copyFileSync', original => (src, dst, mode) => {
      if (snapshotCopyFaults === 0 && String(dst).includes(`.${PLUGIN_NAME}.backup-`) && path.basename(String(dst)) === 'README.md') {
        snapshotCopyFaults++;
        // Simulate a partial file left behind before COPYFILE_EXCL retry!
        fs.writeFileSync(dst, 'partial');
        throw Object.assign(new Error('transient snapshot copyFile EBUSY'), { code: 'EBUSY' });
      }
      return original(src, dst, mode);
    });
    const unhookRead = hookFs(t, 'readFileSync', original => (file, ...args) => {
      if (markerMovedToDest && finalVerifyReadFaults === 0 && path.resolve(String(file)) === path.resolve(path.join(agDestination, 'README.md'))) {
        finalVerifyReadFaults++;
        throw Object.assign(new Error('transient final verifyStageFiles read EBUSY'), { code: 'EBUSY' });
      }
      return original(file, ...args);
    });

    const second = await main(['--antigravity'], {
      homeDir,
      env: { MULTI_AGENT_BRIDGE_STATE_DIR: altStateDir },
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 25, fileTimeoutMs: 1000 },
    });
    unhookRename();
    unhookReaddir();
    unhookCopy();
    unhookRead();

    assert.equal(second.antigravityInPlaceReplaced, true);
    assert.equal(snapshotReaddirFaults, 1);
    assert.equal(snapshotCopyFaults, 1);
    assert.equal(finalVerifyReadFaults, 1);
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }

  // 2. Live in-place restore retries transient EBUSY in moveStagedFile's scratchDir copyPrivateFile after cleaning partial `from`.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    // Mutate one runtime file in source? No — mutate a file in agDestination? No, keep stage valid!
    // Changing package.json or forcing an actual differing file isn't even needed if README or mcp_config differs;
    // give the second install a distinct stateDir so mcp_config.json differs and triggers a real file replacement + restore!
    const altStateDir = path.join(homeDir, 'alt-state');
    const originalMcpConfig = fs.readFileSync(path.join(agDestination, 'mcp_config.json'), 'utf8');

    let restoreCopyFaults = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('forced in-place upgrade for restore test'), { code: 'EBUSY' });
      }
      // Fail publish on plugin.json (a trigger file moved AFTER mcp_config.json is already updated, Wait: check trigger order!).
      // In IN_PLACE_LAST_FILES: mcp_config.json is 4, plugin.json is 5, package.json is 6, .bridge-installed is 7!
      // So failing .bridge-installed during publish guarantees mcp_config.json was already replaced and MUST be restored via scratchDir!
      if (!String(from).includes('.restore-') && path.resolve(String(to)) === path.resolve(path.join(agDestination, '.bridge-installed'))) {
        throw Object.assign(new Error('forced publish failure on .bridge-installed'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs(t, 'copyFileSync', original => (src, dst, mode) => {
      if (restoreCopyFaults === 0 && String(dst).includes('.restore-') && path.basename(String(dst)) === 'mcp_config.json') {
        restoreCopyFaults++;
        // Leave partial `from` file behind to verify cleanup before retrying COPYFILE_EXCL.
        fs.writeFileSync(dst, '{"partial":true}');
        throw Object.assign(new Error('transient restore copyFile EBUSY'), { code: 'EBUSY' });
      }
      return original(src, dst, mode);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: { MULTI_AGENT_BRIDGE_STATE_DIR: altStateDir },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 25, fileTimeoutMs: 120 },
      }),
      /Could not update a runtime file in place.*Previous installation.*was restored/,
    );
    unhookRename();
    unhookCopy();

    assert.equal(restoreCopyFaults, 1, 'restore path must have hit and recovered from partial copyPrivateFile EBUSY');
    assert.equal(fs.readFileSync(path.join(agDestination, 'mcp_config.json'), 'utf8'), originalMcpConfig);
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }
});

test('R10 C10 P1-1: removeInstallerBackupDirIfEmpty retries NTFS delete-pending ENOTEMPTY, fails closed on unexpected entries, and retries marker recreate with parent/link/EEXIST checks', t => {
  // 1. Transient ENOTEMPTY where readdirSync reports only .bridge-installed (NTFS STATUS_DELETE_PENDING) retries and succeeds.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 500 },
    });
    const sidecarBackupDir = path.join(path.dirname(prepared.antigravitySidecarPath), '.multi-agent-bridge-backups');
    let rmdirAttempts = 0;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        rmdirAttempts++;
        if (rmdirAttempts === 1) throw Object.assign(new Error('NTFS delete pending ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (dir, ...args) => {
      if (rmdirAttempts === 1 && path.resolve(String(dir)) === path.resolve(sidecarBackupDir) && args.length === 0) {
        return ['.bridge-installed'];
      }
      return original(dir, ...args);
    });

    prepared.undo();
    unhookRmdir();
    unhookReaddir();
    assert.equal(rmdirAttempts, 2, 'ENOTEMPTY with only .bridge-installed must retry within deadline');
    assert.equal(fs.existsSync(sidecarBackupDir), false);
  }

  // 2. ENOTEMPTY with an unexpected concurrent user file fails closed immediately (1 attempt, no spin) and restores the ownership marker.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 1000 },
    });
    const sidecarBackupDir = path.join(path.dirname(prepared.antigravitySidecarPath), '.multi-agent-bridge-backups');
    const markerPath = path.join(sidecarBackupDir, '.bridge-installed');
    const userFile = path.join(sidecarBackupDir, 'user-note.txt');
    let rmdirAttempts = 0;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        rmdirAttempts++;
        fs.writeFileSync(userFile, 'keep me');
        throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });

    assert.throws(() => prepared.undo(), err => err?.code === 'ENOTEMPTY');
    unhookRmdir();
    assert.equal(rmdirAttempts, 1, 'ENOTEMPTY with unexpected user file must fail closed immediately without retrying');
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep me');
    assert.equal(fs.readFileSync(markerPath, 'utf8'), 'multi-agent-bridge installer v2\n');
  }

  // 3. Marker recreate under retryOnSharingError retries transient EACCES, ignores EEXIST only when markerText matches, and refuses foreign EEXIST/symlinked parent.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 150 },
    });
    const sidecarBackupDir = path.join(path.dirname(prepared.antigravitySidecarPath), '.multi-agent-bridge-backups');
    const markerPath = path.join(sidecarBackupDir, '.bridge-installed');
    let recreateAttempts = 0;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        throw Object.assign(new Error('persistent backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookWrite = hookFs(t, 'writeFileSync', original => (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(markerPath)) {
        recreateAttempts++;
        if (recreateAttempts === 1) throw Object.assign(new Error('NTFS delete-pending EACCES'), { code: 'EACCES' });
      }
      return original(file, ...args);
    });

    assert.throws(() => prepared.undo(), err => err?.code === 'EBUSY');
    unhookRmdir();
    unhookWrite();
    assert.equal(recreateAttempts, 2, 'marker recreate must retry transient sharing error');
    assert.equal(fs.readFileSync(markerPath, 'utf8'), 'multi-agent-bridge installer v2\n');
  }

  // 4. Marker recreate under EEXIST preserves a foreign marker (does not overwrite) and refuses a symlinked parent.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 100 },
    });
    const sidecarBackupDir = path.join(path.dirname(prepared.antigravitySidecarPath), '.multi-agent-bridge-backups');
    const markerPath = path.join(sidecarBackupDir, '.bridge-installed');
    let rmdirFailed = false;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(sidecarBackupDir)) {
        if (!rmdirFailed) {
          rmdirFailed = true;
          fs.writeFileSync(markerPath, 'foreign-content\n');
        }
        throw Object.assign(new Error('persistent backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    assert.throws(() => prepared.undo(), err => err?.code === 'EBUSY');
    unhookRmdir();
    assert.equal(fs.readFileSync(markerPath, 'utf8'), 'foreign-content\n', 'foreign marker hitting EEXIST must not be overwritten');
  }
});

test('R10 C10 P2-3: Antigravity staging destination check uses realpathCanonical for Windows device prefixes and 8.3 short paths', t => {
  const { homeDir } = installerFixture(t);
  const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
  fs.mkdirSync(agDestination, { recursive: true });
  const origNative = fs.realpathSync.native;
  const origRealpath = fs.realpathSync;
  const destResolved = path.resolve(agDestination);
  const canonicalRepo = origNative(repoRoot);

  fs.realpathSync.native = target => {
    const resolved = path.resolve(String(target));
    if (resolved === destResolved) {
      return process.platform === 'win32' ? `\\\\?\\${path.dirname(canonicalRepo)}` : path.dirname(canonicalRepo);
    }
    return origNative(target);
  };
  fs.realpathSync = Object.assign(target => {
    if (path.resolve(String(target)) === destResolved) {
      return path.join(path.dirname(destResolved), '7496~1', PLUGIN_NAME);
    }
    return origRealpath(target);
  }, { native: fs.realpathSync.native });

  try {
    assert.throws(
      () => prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} }),
      /The Antigravity staging destination must be separate from the source repository\./,
    );
  } finally {
    fs.realpathSync = origRealpath;
    fs.realpathSync.native = origNative;
  }
});

test('R11 C10 P1-1: Antigravity delete-pending ENOTEMPTY retries in removeVerifiedTree, resolvePathTypeCollisions, removeTemporaryStage, and scratch rmSync', async t => {
  // 1. removeVerifiedTree (via backup pruning) retries ENOTEMPTY on subdir & root when readdir lists only expected deleted children,
  //    and fails closed immediately when an unexpected entry is present.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.gemini', 'config');
    const opts = { homeDir, env: {}, log() {}, liveUpgrade: { enabled: true, fileTimeoutMs: 500 } };
    const first = await main(['--antigravity'], opts);
    const second = await main(['--antigravity'], opts);
    assert.ok(second.antigravityBackupDirectory);
    // Create an older verified backup that pruning will delete via removeVerifiedTree.
    const olderBackup = path.join(configDir, `.${PLUGIN_NAME}.backup-20000101000000000-00000000-0000-4000-8000-000000000001`);
    fs.cpSync(second.antigravityBackupDirectory, olderBackup, { recursive: true });
    const olderSubdir = path.join(olderBackup, 'config');
    let subdirAttempts = 0;
    let rootAttempts = 0;

    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(olderSubdir) && ++subdirAttempts === 1) {
        throw Object.assign(new Error('delete-pending subdir ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      if (resolved === path.resolve(olderBackup) && ++rootAttempts === 1) {
        throw Object.assign(new Error('delete-pending root ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, options) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(olderSubdir) && subdirAttempts === 1) {
        // Simulate NTFS delete-pending ghost entry (uppercase variant on case-insensitive FS).
        return [process.platform === 'win32' || process.platform === 'darwin' ? 'PLUGIN-SOURCE.JSON' : 'plugin-source.json'];
      }
      if (resolved === path.resolve(olderBackup) && rootAttempts === 1) {
        return ['.bridge-installed', 'config'];
      }
      return original(target, options);
    });

    const third = await main(['--antigravity'], opts);
    unhookRmdir();
    unhookReaddir();
    assert.equal(third.cleanupPending, undefined, 'transient delete-pending ENOTEMPTY must retry and succeed');
    assert.equal(subdirAttempts, 2, 'subdir rmdirSync must retry once on expected delete-pending child');
    assert.equal(rootAttempts, 2, 'root rmdirSync must retry once on expected delete-pending children');
    assert.equal(fs.existsSync(olderBackup), false, 'older backup must be completely removed');

    // Now simulate an UNEXPECTED entry appearing during ENOTEMPTY -> must fail closed on attempt 1!
    const strayBackup = path.join(configDir, `.${PLUGIN_NAME}.backup-20000101000000001-00000000-0000-4000-8000-000000000002`);
    fs.cpSync(third.antigravityBackupDirectory, strayBackup, { recursive: true });
    const straySubdir = path.join(strayBackup, 'config');
    let strayAttempts = 0;
    const unhookStrayRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(straySubdir)) {
        strayAttempts++;
        fs.writeFileSync(path.join(straySubdir, 'unexpected.txt'), 'keep');
        throw Object.assign(new Error('unexpected child ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const fourth = await main(['--antigravity'], opts);
    unhookStrayRmdir();
    assert.equal(fourth.cleanupPending, true, 'unexpected child must fail closed without retrying');
    assert.equal(strayAttempts, 1, 'unexpected child must abort on attempt 1 (no wait loop)');
    assert.equal(fs.readFileSync(path.join(straySubdir, 'unexpected.txt'), 'utf8'), 'keep');
  }

  // 2. resolvePathTypeCollisions retries delete-pending ENOTEMPTY on a colliding directory whose file was just unlinked,
  //    and removeTemporaryStage retries ENOTEMPTY while rechecking refuseLink on retry.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.gemini', 'config');
    const agDestination = path.join(configDir, 'plugins', PLUGIN_NAME);
    prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} });

    // Replace README.md in the existing stage with a directory README.md/nested.txt so upgrade triggers resolvePathTypeCollisions.
    const collidingDir = path.join(agDestination, 'README.md');
    fs.unlinkSync(collidingDir);
    fs.mkdirSync(collidingDir);
    fs.writeFileSync(path.join(collidingDir, 'nested.txt'), 'old');
    rewriteStageMarker(agDestination);

    let collideRmdirAttempts = 0;
    let stageRmAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(collidingDir) && ++collideRmdirAttempts === 1) {
        throw Object.assign(new Error('delete-pending collision ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, options) => {
      if (path.resolve(String(target)) === path.resolve(collidingDir) && collideRmdirAttempts === 1) {
        return ['nested.txt'];
      }
      return original(target, options);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, options) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && ++stageRmAttempts === 1) {
        throw Object.assign(new Error('temp stage ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target, options);
    });

    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
    });
    unhookRename();
    unhookRmdir();
    unhookReaddir();
    unhookRm();

    assert.equal(prepared.antigravityInPlaceReplaced, true);
    assert.equal(collideRmdirAttempts, 2, 'resolvePathTypeCollisions must retry ENOTEMPTY for unlinked child nested.txt');
    assert.equal(stageRmAttempts, 2, 'removeTemporaryStage must retry ENOTEMPTY when liveUpgrade.enabled=true');
    assert.equal(fs.lstatSync(collidingDir).isFile(), true, 'colliding directory must be replaced by README.md regular file');
  }

  // 3. removeTemporaryStage re-checks refuseLink inside the retry loop (swapping stage dir to symlink during ENOTEMPTY retry aborts safely).
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.gemini', 'config');
    const agDestination = path.join(configDir, 'plugins', PLUGIN_NAME);
    prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} });

    const outsideDir = path.join(homeDir, 'outside-stage-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideSentinel = path.join(outsideDir, 'keep.txt');
    fs.writeFileSync(outsideSentinel, 'do-not-delete');

    let stagePath = null;
    let swapped = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, options) => {
      const targetStr = String(target);
      if (!swapped && path.basename(targetStr).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        swapped = true;
        stagePath = targetStr;
        const movedAside = `${targetStr}.aside`;
        fs.renameSync(targetStr, movedAside);
        fs.symlinkSync(outsideDir, targetStr, process.platform === 'win32' ? 'junction' : 'dir');
        throw Object.assign(new Error('transient stage rm ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target, options);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookRename();
    unhookRm();
    assert.equal(swapped, true);
    assert.ok(stagePath);
    assert.equal(fs.readFileSync(outsideSentinel, 'utf8'), 'do-not-delete', 'removeTemporaryStage retry must not delete through a swapped symlink');
  }

  // 4. snapshotDirectory / agBackupDirectory failure-path scratch rmSync retries ENOTEMPTY when liveUpgrade.enabled=true.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.gemini', 'config');
    const agDestination = path.join(configDir, 'plugins', PLUGIN_NAME);
    prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} });

    let failedCopy = false;
    let rmAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs(t, 'copyFileSync', original => (src, dst, mode) => {
      if (!failedCopy && path.resolve(String(src)).startsWith(path.resolve(agDestination)) && path.basename(String(dst)).endsWith('.mjs')) {
        failedCopy = true;
        throw Object.assign(new Error('snapshot copy EIO'), { code: 'EIO' });
      }
      return original(src, dst, mode);
    });
    const unhookRm = hookFs(t, 'rmSync', original => (target, options) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        rmAttempts++;
        if (rmAttempts === 1) throw Object.assign(new Error('scratch rm ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target, options);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      /EIO/,
    );
    unhookRename();
    unhookCopy();
    unhookRm();

    assert.equal(rmAttempts, 2, 'snapshotDirectory failure-path rmSync must retry transient ENOTEMPTY');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'failed snapshot backup dir must be removed after ENOTEMPTY retry',
    );
  }
});

test('R12 C10 P1-1: Antigravity syncStageInPlace and removeStageInPlace retry delete-pending ENOTEMPTY and fail closed on unexpected children', async t => {
  const caseFold = process.platform === 'win32' || process.platform === 'darwin';

  // 1. syncStageInPlace removes obsolete nested dirs through rmdirWithDeletePendingRetry using staleFiles + obsoleteDirs allowlist.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/obsolete-ghost/nested/stale.mjs': 'export const stale = 1;\n' },
    });
    const parentObsolete = path.join(agDestination, 'lib', 'obsolete-ghost');
    const nestedObsolete = path.join(parentObsolete, 'nested');

    let nestedAttempts = 0;
    let parentAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(nestedObsolete) && ++nestedAttempts === 1) {
        throw Object.assign(new Error('delete-pending nested obsolete ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      if (resolved === path.resolve(parentObsolete) && ++parentAttempts === 1) {
        throw Object.assign(new Error('delete-pending parent obsolete ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, options) => {
      const resolved = path.resolve(String(target));
      if (options === undefined && resolved === path.resolve(nestedObsolete) && nestedAttempts === 1) {
        return [caseFold ? 'STALE.MJS' : 'stale.mjs'];
      }
      if (options === undefined && resolved === path.resolve(parentObsolete) && parentAttempts === 1) {
        return [caseFold ? 'NESTED' : 'nested'];
      }
      return original(target, options);
    });

    const upgraded = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
    });
    unhookReaddir();
    unhookRmdir();
    unhookRename();

    assert.equal(upgraded.antigravityInPlaceReplaced, true);
    assert.equal(nestedAttempts, 2, 'nested obsolete dir must retry ENOTEMPTY for unlinked stale file');
    assert.equal(parentAttempts, 2, 'parent obsolete dir must retry ENOTEMPTY for removed nested obsolete dir');
    assert.equal(fs.existsSync(parentObsolete), false, 'obsolete directory tree must be completely removed');
    assert.equal(antigravityStageKind(agDestination), 'owned');
  }

  // 2. syncStageInPlace fails closed on attempt 1 (no spin) when an unexpected file appears inside an obsolete dir during ENOTEMPTY.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/obsolete-stray/old.mjs': 'export const old = 1;\n' },
    });
    const strayDir = path.join(agDestination, 'lib', 'obsolete-stray');
    const strayFile = path.join(strayDir, 'stray-user.txt');
    let strayRmdirAttempts = 0;

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(strayDir)) {
        strayRmdirAttempts++;
        if (strayRmdirAttempts === 1) fs.writeFileSync(strayFile, 'keep-stray');
        throw Object.assign(new Error('unexpected entry ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--antigravity'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      /ENOTEMPTY|Could not update/,
    );
    unhookRmdir();
    unhookRename();

    assert.equal(strayRmdirAttempts, 1, 'unexpected entry in obsolete dir must fail closed on attempt 1');
    assert.equal(fs.readFileSync(strayFile, 'utf8'), 'keep-stray');
  }

  // 3. removeStageInPlace snapshots allowedChildrenByDir before unlinkStageFile mutates destTree.files
  //    and retries delete-pending ENOTEMPTY on both subdirs and root destination.
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const configSubdir = path.join(agDestination, 'config');
    const sidecarPath = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
    let inRollback = false;
    let configDirAttempts = 0;
    let rootAttempts = 0;

    const unhookLink = hookFs(t, 'linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (inRollback && path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('locked destination forces undoInPlace remove'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      const resolved = path.resolve(String(target));
      if (inRollback && resolved === path.resolve(configSubdir) && ++configDirAttempts === 1) {
        throw Object.assign(new Error('delete-pending removeStageInPlace subdir ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      if (inRollback && resolved === path.resolve(agDestination) && ++rootAttempts === 1) {
        throw Object.assign(new Error('delete-pending removeStageInPlace root ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, options) => {
      const resolved = path.resolve(String(target));
      if (inRollback && options === undefined && resolved === path.resolve(configSubdir) && configDirAttempts === 1) {
        return [caseFold ? 'PLUGIN-SOURCE.JSON' : 'plugin-source.json'];
      }
      if (inRollback && options === undefined && resolved === path.resolve(agDestination) && rootAttempts === 1) {
        return [caseFold ? '.BRIDGE-INSTALLED' : '.bridge-installed', caseFold ? 'CONFIG' : 'config'];
      }
      return original(target, options);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'EIO' && !/Rollback could not finish/.test(err.message),
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();
    unhookLink();

    assert.equal(configDirAttempts, 2, 'removeStageInPlace subdir must retry ENOTEMPTY using pre-unlink snapshot');
    assert.equal(rootAttempts, 2, 'removeStageInPlace root destination must retry ENOTEMPTY using snapshotted direct children');
    assert.equal(fs.existsSync(agDestination), false, 'fresh destination must be completely removed after ENOTEMPTY retry');
  }

  // 4. removeStageInPlace root fails closed on attempt 1 when an unexpected concurrent file is present.
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const sidecarPath = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
    const userFile = path.join(agDestination, 'concurrent-user.txt');
    let inRollback = false;
    let rootAttempts = 0;

    const unhookLink = hookFs(t, 'linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (inRollback && path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('locked destination forces undoInPlace remove'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (inRollback && path.resolve(String(target)) === path.resolve(agDestination)) {
        rootAttempts++;
        if (rootAttempts === 1) fs.writeFileSync(userFile, 'keep-user-file');
        throw Object.assign(new Error('unexpected root entry ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      /Rollback could not finish/,
    );
    unhookRmdir();
    unhookRename();
    unhookLink();

    assert.equal(rootAttempts, 1, 'removeStageInPlace root with unexpected file must fail closed on attempt 1');
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep-user-file');
  }
});

test('R12 C10 P2-1: Antigravity undoInPlace agTemporary and inPlace.restore scratchDir mkdirSync retry sharing errors and refuse symlinks', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Transient EACCES on agTemporary mkdirSync and EBUSY on .restore-* scratchDir mkdirSync retry cleanly during undoInPlace.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const sidecarPath = first.antigravitySidecarPath;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });
    fs.writeFileSync(sidecarPath, '{"stale":true}\n');

    let inRollback = false;
    let agTempMkdirAttempts = 0;
    let scratchMkdirAttempts = 0;

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs(t, 'mkdirSync', original => (target, opts) => {
      const base = path.basename(String(target));
      if (inRollback && base.startsWith(`.${PLUGIN_NAME}.stage-`) && ++agTempMkdirAttempts === 1) {
        throw Object.assign(new Error('NTFS delete-pending agTemporary EACCES'), { code: 'EACCES' });
      }
      if (inRollback && base.startsWith('.restore-') && ++scratchMkdirAttempts === 1) {
        throw Object.assign(new Error('transient scratchDir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'EIO' && !/Rollback could not finish/.test(err.message),
    );
    unhookMkdir();
    unhookRename();

    assert.equal(agTempMkdirAttempts, 2, 'undoInPlace must retry transient EACCES on agTemporary mkdirSync');
    assert.equal(scratchMkdirAttempts, 2, 'inPlace.restore must retry transient EBUSY on scratchDir mkdirSync');
    assert.equal(readJson(path.join(agDestination, 'plugin.json')).version, '1.0.0');
    assert.equal(antigravityStageKind(agDestination), 'owned');
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
    );
  }

  // 2. Symlink/junction created at agTemporary during undoInPlace retry is refused by refuseLink without touching outsideDir.
  {
    const { homeDir } = installerFixture(t);
    const outsideDir = path.join(homeDir, 'outside-ag-temp');
    fs.mkdirSync(outsideDir, { recursive: true });
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const sidecarPath = first.antigravitySidecarPath;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });
    fs.writeFileSync(sidecarPath, '{"stale":true}\n');

    let inRollback = false;
    let agTempMkdirAttempts = 0;

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs(t, 'mkdirSync', original => (target, opts) => {
      const targetStr = String(target);
      if (inRollback && path.basename(targetStr).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        agTempMkdirAttempts++;
        if (agTempMkdirAttempts === 1) {
          fs.symlinkSync(outsideDir, targetStr, linkType);
          throw Object.assign(new Error('transient agTemporary EACCES'), { code: 'EACCES' });
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link/.test(error.message),
    );
    unhookMkdir();
    unhookRename();

    assert.equal(agTempMkdirAttempts, 1, 'refuseLink must abort before second mkdirSync on symlinked agTemporary');
    assert.deepEqual(fs.readdirSync(outsideDir), [], 'must never create restore scratch inside symlink target');
  }

  // 3. Symlink/junction created at scratchDir during inPlace.restore retry is refused by refuseLink without writing into outsideDir.
  {
    const { homeDir } = installerFixture(t);
    const outsideDir = path.join(homeDir, 'outside-ag-scratch');
    fs.mkdirSync(outsideDir, { recursive: true });
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const sidecarPath = first.antigravitySidecarPath;
    seedPriorAntigravityRelease(agDestination, { version: '1.0.0' });
    fs.writeFileSync(sidecarPath, '{"stale":true}\n');

    let inRollback = false;
    let scratchMkdirAttempts = 0;

    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs(t, 'mkdirSync', original => (target, opts) => {
      const targetStr = String(target);
      if (inRollback && path.basename(targetStr).startsWith('.restore-')) {
        scratchMkdirAttempts++;
        if (scratchMkdirAttempts === 1) {
          fs.symlinkSync(outsideDir, targetStr, linkType);
          throw Object.assign(new Error('transient scratchDir EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link/.test(error.message),
    );
    unhookMkdir();
    unhookRename();

    assert.equal(scratchMkdirAttempts, 1, 'refuseLink must abort before second mkdirSync on symlinked scratchDir');
    assert.deepEqual(fs.readdirSync(outsideDir), [], 'must never copy restore files into symlinked scratchDir target');
  }
});

test('R13 C10 P2-1: Antigravity renameDirectoryWithRetry, removeVacantDirectory, and vacant-dir restrictDirectory recheck checkStageParent and target links', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Swapping ~/.gemini/config/plugins to a symlink/junction during agDestination -> agBackupDirectory rename retry aborts via checkStageParent.
  {
    const { homeDir } = installerFixture(t);
    const outsidePlugins = path.join(homeDir, 'outside-ag-plugins');
    fs.mkdirSync(outsidePlugins, { recursive: true });
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const agPluginsDir = path.dirname(agDestination);

    let backupRenameAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupRenameAttempts++;
        if (backupRenameAttempts === 1) {
          original(agPluginsDir, path.join(homeDir, 'relocated-ag-plugins'));
          fs.symlinkSync(outsidePlugins, agPluginsDir, linkType);
          throw Object.assign(new Error('transient ag backup rename EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(from, to);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookRename();

    assert.equal(backupRenameAttempts, 1, 'checkStageParent must abort before second renameSync on symlinked plugins parent');
    assert.deepEqual(fs.readdirSync(outsidePlugins), [], 'must not move or write inside symlinked plugins parent');
  }

  // 2. Replacing agDestination with a symlink/junction during agTemporary -> agDestination rename retry aborts via refuseLink(destination).
  {
    const { homeDir } = installerFixture(t);
    const outsideDest = path.join(homeDir, 'outside-ag-dest');
    fs.mkdirSync(outsideDest, { recursive: true });
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);

    let publishRenameAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.basename(String(from)).startsWith(`.${PLUGIN_NAME}.stage-`) && path.resolve(String(to)) === path.resolve(agDestination)) {
        publishRenameAttempts++;
        if (publishRenameAttempts === 1) {
          fs.symlinkSync(outsideDest, agDestination, linkType);
          throw Object.assign(new Error('transient ag publish rename EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(from, to);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookRename();

    assert.equal(publishRenameAttempts, 1, 'refuseLink(destination) must abort before second renameSync');
    assert.deepEqual(fs.readdirSync(outsideDest), [], 'must not touch symlinked agDestination target');
  }

  // 3. removeVacantDirectory catch invokes checkStageParent before isVacantDirectory when agPluginsDir becomes a link on EBUSY.
  {
    const { homeDir } = installerFixture(t);
    const agPluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    const agDestination = path.join(agPluginsDir, PLUGIN_NAME);
    const outsidePlugins = path.join(homeDir, 'outside-ag-vacant-parent');
    const outsideVacant = path.join(outsidePlugins, PLUGIN_NAME);
    fs.mkdirSync(agDestination, { recursive: true });
    fs.mkdirSync(outsideVacant, { recursive: true });

    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(agDestination) && !sawBusy) {
        sawBusy = true;
        fs.renameSync(agPluginsDir, path.join(homeDir, 'relocated-ag-vacant-parent'));
        fs.symlinkSync(outsidePlugins, agPluginsDir, linkType);
        throw Object.assign(new Error('vacant agDestination EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(agDestination)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookReaddir();
    unhookRmdir();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, 'removeVacantDirectory catch must run checkStageParent before isVacantDirectory');
    assert.deepEqual(fs.readdirSync(outsideVacant), [], 'must not publish into symlinked vacant parent');
  }

  // 4. Swapping agDestination to a symlink/junction right after removeVacantDirectory returns is refused before restrictDirectory(agDestination).
  {
    const { homeDir } = installerFixture(t);
    const agDestination = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    const outsideTarget = path.join(homeDir, 'outside-ag-restrict');
    fs.mkdirSync(agDestination, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    if (process.platform !== 'win32') fs.chmodSync(outsideTarget, 0o755);

    let sawBusy = false;
    let swapped = false;
    const origRmdir = fs.rmdirSync;
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(agDestination)) {
        sawBusy = true;
        throw Object.assign(new Error('vacant agDestination EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      const result = original(target, opts);
      if (sawBusy && !swapped && path.resolve(String(target)) === path.resolve(agDestination)) {
        swapped = true;
        origRmdir(agDestination);
        fs.symlinkSync(outsideTarget, agDestination, linkType);
      }
      return result;
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookReaddir();
    unhookRmdir();

    assert.equal(swapped, true);
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must refuse link before restrictDirectory and inPlace.publish');
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(outsideTarget).mode & 0o777, 0o755, 'restrictDirectory must not chmod through symlinked agDestination');
    }
  }
});

test('R13 C10 P2-2: Antigravity prepareAntigravityStage cleans truncated sidecar .bridge-installed with retry and link checks and preserves competing EEXIST marker', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Truncated 0-byte sidecar .bridge-installed from ENOSPC is retry-unlinked across transient EBUSY so retries are never wedged.
  {
    const { homeDir } = installerFixture(t);
    const sidecarDir = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host');
    const sidecarMarkerPath = path.join(sidecarDir, '.bridge-installed');
    let failedWrite = false;
    let unlinkAttempts = 0;

    const unhookWrite = hookFs(t, 'writeFileSync', original => (file, ...args) => {
      if (!failedWrite && path.resolve(String(file)) === path.resolve(sidecarMarkerPath)) {
        failedWrite = true;
        original(file, '', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated sidecar marker ENOSPC'), { code: 'ENOSPC' });
      }
      return original(file, ...args);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => file => {
      if (path.resolve(String(file)) === path.resolve(sidecarMarkerPath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) throw Object.assign(new Error('transient AV EBUSY on sidecar marker'), { code: 'EBUSY' });
      }
      return original(file);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 200, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'ENOSPC' && !/Rollback could not finish/.test(err.message),
    );
    unhookUnlink();
    unhookWrite();

    assert.equal(failedWrite, true);
    assert.equal(unlinkAttempts, 2, 'sidecar partial marker cleanup must retry transient EBUSY');
    assert.equal(fs.existsSync(sidecarMarkerPath), false, 'truncated sidecar marker must be unlinked before rethrowing');

    // Subsequent --antigravity install succeeds cleanly (not wedged by assertSidecarDirectoryOwned).
    const recovered = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(antigravityStageKind(recovered.antigravityDestination), 'owned');
    assert.equal(fs.existsSync(recovered.antigravitySidecarPath), true);
  }

  // 2. Competing writer EEXIST on sidecar .bridge-installed preserves the competing marker untouched.
  {
    const { homeDir } = installerFixture(t);
    const sidecarDir = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host');
    const sidecarMarkerPath = path.join(sidecarDir, '.bridge-installed');
    let raced = false;

    const unhookWrite = hookFs(t, 'writeFileSync', original => (file, ...args) => {
      if (!raced && path.resolve(String(file)) === path.resolve(sidecarMarkerPath)) {
        raced = true;
        original(file, 'competing-sidecar-marker\n', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated competing sidecar marker EEXIST'), { code: 'EEXIST' });
      }
      return original(file, ...args);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 200, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'EEXIST',
    );
    unhookWrite();

    assert.equal(raced, true);
    assert.equal(fs.readFileSync(sidecarMarkerPath, 'utf8'), 'competing-sidecar-marker\n', 'EEXIST must preserve competing sidecar marker');
  }

  // 3. Swapping sidecarDir to a symlink/junction during partial sidecar marker unlink retry aborts via checkSidecarParent without unlinking outside decoy.
  {
    const { homeDir } = installerFixture(t);
    const sidecarDir = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host');
    const sidecarMarkerPath = path.join(sidecarDir, '.bridge-installed');
    const outsideSidecar = path.join(homeDir, 'outside-sidecar-dir');
    const outsideMarker = path.join(outsideSidecar, '.bridge-installed');
    fs.mkdirSync(outsideSidecar, { recursive: true });
    fs.writeFileSync(outsideMarker, 'keep-outside-sidecar-marker\n');

    let unlinkAttempts = 0;
    const unhookWrite = hookFs(t, 'writeFileSync', original => (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(sidecarMarkerPath)) {
        original(file, '', { flag: 'wx', mode: 0o600 });
        throw Object.assign(new Error('simulated sidecar marker EIO'), { code: 'EIO' });
      }
      return original(file, ...args);
    });
    const unhookUnlink = hookFs(t, 'unlinkSync', original => file => {
      if (path.resolve(String(file)) === path.resolve(sidecarMarkerPath)) {
        unlinkAttempts++;
        if (unlinkAttempts === 1) {
          fs.renameSync(sidecarDir, path.join(homeDir, 'relocated-sidecar-dir'));
          fs.symlinkSync(outsideSidecar, sidecarDir, linkType);
          throw Object.assign(new Error('transient EBUSY before sidecarDir swap'), { code: 'EBUSY' });
        }
      }
      return original(file);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 200, fileTimeoutMs: 500 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to traverse symbolic link\./.test(error.message),
    );
    unhookUnlink();
    unhookWrite();

    assert.equal(unlinkAttempts, 1, 'checkSidecarParent must abort partial sidecar marker unlink before retry 2');
    assert.equal(fs.readFileSync(outsideMarker, 'utf8'), 'keep-outside-sidecar-marker\n', 'must never unlink outside decoy through symlinked sidecarDir');
  }
});

test('R14 C10 P2-2: Antigravity snapshotDirectory rechecks backupDir before restrictDirectory and verifies source/backup ancestors on every copyWalk and copySnapshotFile retry', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Swapping backupDir to a symlink/junction right after mkdirSync aborts before restrictDirectory(backupDir).
  {
    const { homeDir } = installerFixture(t);
    const outsideTarget = path.join(homeDir, 'outside-ag-snap-restrict');
    fs.mkdirSync(outsideTarget, { recursive: true });
    if (process.platform !== 'win32') fs.chmodSync(outsideTarget, 0o755);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;

    let swapped = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs(t, 'mkdirSync', original => (target, opts) => {
      const res = original(target, opts);
      const targetStr = String(target);
      if (!swapped && path.basename(targetStr).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        swapped = true;
        fs.rmdirSync(targetStr);
        fs.symlinkSync(outsideTarget, targetStr, linkType);
      }
      return res;
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookMkdir();
    unhookRename();

    assert.equal(swapped, true);
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must not copy snapshot files into symlinked backupDir');
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(outsideTarget).mode & 0o777, 0o755, 'restrictDirectory must not chmod through symlinked backupDir');
    }
  }

  // 2. Swapping sourceDir/lib to a symlink/junction during copyWalk readdirSync retry aborts via verifyAncestorsNoLinks(sourceDir, 'lib/_').
  {
    const { homeDir } = installerFixture(t);
    const outsideLib = path.join(homeDir, 'outside-ag-snap-lib');
    fs.mkdirSync(outsideLib, { recursive: true });
    fs.writeFileSync(path.join(outsideLib, 'decoy.mjs'), 'export const decoy = true;\n');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const libDir = path.join(agDestination, 'lib');

    let inSnapshot = false;
    let libReaddirAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        inSnapshot = true;
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      if (inSnapshot && opts === undefined && path.resolve(String(target)) === path.resolve(libDir)) {
        libReaddirAttempts++;
        if (libReaddirAttempts === 1) {
          fs.renameSync(libDir, path.join(homeDir, 'relocated-ag-snap-lib'));
          fs.symlinkSync(outsideLib, libDir, linkType);
          throw Object.assign(new Error('transient snapshot readdir EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookReaddir();
    unhookRename();

    assert.equal(libReaddirAttempts, 1, 'verifyAncestorsNoLinks must abort before second readdirSync on symlinked source subdir');
  }

  // 3. Swapping sourceDir/config to a symlink/junction during copyWalk lstatSync(srcEntry) retry aborts via verifyAncestorsNoLinks(sourceDir, rel).
  {
    const { homeDir } = installerFixture(t);
    const outsideConfig = path.join(homeDir, 'outside-ag-snap-config');
    fs.mkdirSync(outsideConfig, { recursive: true });
    fs.writeFileSync(path.join(outsideConfig, 'plugin-source.json'), '{}');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    const configSubdir = path.join(agDestination, 'config');
    const targetEntry = path.join(configSubdir, 'plugin-source.json');

    let inSnapshot = false;
    let entryLstatAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        inSnapshot = true;
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookLstat = hookFs(t, 'lstatSync', original => (target, opts) => {
      if (inSnapshot && path.resolve(String(target)) === path.resolve(targetEntry)) {
        entryLstatAttempts++;
        if (entryLstatAttempts === 1) {
          fs.renameSync(configSubdir, path.join(homeDir, 'relocated-ag-snap-config'));
          fs.symlinkSync(outsideConfig, configSubdir, linkType);
          throw Object.assign(new Error('transient snapshot lstat EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookLstat();
    unhookRename();

    assert.equal(entryLstatAttempts, 1, 'verifyAncestorsNoLinks must abort before second lstatSync(srcEntry)');
  }

  // 4. Swapping backupDir/lib to a symlink/junction during copyWalk mkdirSync(dstEntry) retry aborts via verifyAncestorsNoLinks(backupDir, rel).
  {
    const { homeDir } = installerFixture(t);
    const outsideLib = path.join(homeDir, 'outside-ag-snap-dst-lib');
    fs.mkdirSync(outsideLib, { recursive: true });
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;

    let backupDir = null;
    let nestedMkdirAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupDir = String(to);
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs(t, 'mkdirSync', original => (target, opts) => {
      if (backupDir) {
        const expectedProviders = path.resolve(backupDir, 'lib', 'providers');
        if (path.resolve(String(target)) === expectedProviders) {
          nestedMkdirAttempts++;
          if (nestedMkdirAttempts === 1) {
            const backupLib = path.join(backupDir, 'lib');
            fs.renameSync(backupLib, path.join(homeDir, 'relocated-ag-snap-dst-lib'));
            fs.symlinkSync(outsideLib, backupLib, linkType);
            throw Object.assign(new Error('transient snapshot mkdir EBUSY'), { code: 'EBUSY' });
          }
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookMkdir();
    unhookRename();

    assert.equal(nestedMkdirAttempts, 1, 'verifyAncestorsNoLinks must abort before second mkdirSync(dstEntry)');
    assert.deepEqual(fs.readdirSync(outsideLib), [], 'must not create subdirectory inside symlinked backupDir/lib');
  }

  // 5. Swapping backupDir/lib to a symlink/junction during copySnapshotFile retry aborts before unlinkSync or second copyPrivateFile.
  {
    const { homeDir } = installerFixture(t);
    const outsideLib = path.join(homeDir, 'outside-ag-snap-copy-lib');
    const outsideDecoy = path.join(outsideLib, 'diagnostics.mjs');
    fs.mkdirSync(outsideLib, { recursive: true });
    fs.writeFileSync(outsideDecoy, 'keep-outside-diagnostics');
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;

    let backupDir = null;
    let copyAttempts = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupDir = String(to);
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs(t, 'copyFileSync', original => (src, dst, mode) => {
      if (backupDir && path.resolve(String(dst)) === path.resolve(backupDir, 'lib', 'diagnostics.mjs')) {
        copyAttempts++;
        if (copyAttempts === 1) {
          const backupLib = path.join(backupDir, 'lib');
          fs.renameSync(backupLib, path.join(homeDir, 'relocated-ag-snap-copy-lib'));
          fs.symlinkSync(outsideLib, backupLib, linkType);
          throw Object.assign(new Error('transient snapshot copyFile EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(src, dst, mode);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookCopy();
    unhookRename();

    assert.equal(copyAttempts, 1, 'copySnapshotFile retry must abort via verifyAncestorsNoLinks(backupDir, rel) before retry 2');
    assert.equal(fs.readFileSync(outsideDecoy, 'utf8'), 'keep-outside-diagnostics', 'must neither unlink nor overwrite outside decoy through symlinked backupDir/lib');
  }
});

test('R14 C10 P2-3: Antigravity removeObsoleteDirs and removeStageInPlace catch blocks verify parent, ancestors, and target links before directoryHasOnlyEmptySubdirs', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1a & 1b. removeObsoleteDirs catch refuses symlinked ancestor or symlinked obsolete dir on EBUSY before calling directoryHasOnlyEmptySubdirs.
  for (const kind of ['ancestor', 'target']) {
    const { homeDir } = installerFixture(t);
    const outsideDir = path.join(homeDir, `outside-ag-obsolete-${kind}`);
    fs.mkdirSync(path.join(outsideDir, 'obsolete-child'), { recursive: true });
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/obsolete-parent/obsolete-child/stale.txt': 'stale\n' },
    });
    const obsoleteParent = path.join(agDestination, 'lib', 'obsolete-parent');
    const obsoleteChild = path.join(obsoleteParent, 'obsolete-child');

    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (!sawBusy && path.resolve(String(target)) === path.resolve(obsoleteChild)) {
        sawBusy = true;
        if (kind === 'ancestor') {
          fs.renameSync(obsoleteParent, path.join(homeDir, `relocated-ag-obsolete-${kind}`));
          fs.symlinkSync(outsideDir, obsoleteParent, linkType);
        } else {
          fs.renameSync(obsoleteChild, path.join(homeDir, `relocated-ag-obsolete-${kind}`));
          fs.symlinkSync(outsideDir, obsoleteChild, linkType);
        }
        throw Object.assign(new Error('obsolete dir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(obsoleteChild)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      kind === 'ancestor' ? /Refusing to traverse symbolic link\./ : /Refusing to replace a symbolic link\./,
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, `removeObsoleteDirs catch (${kind}) must not call directoryHasOnlyEmptySubdirs through a link`);
  }

  // 1c. removeObsoleteDirs catch continues cleanly when ancestor vanishes (ENOENT) before verifyAncestorsNoLinks(..., { allowMissing: true }).
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const agDestination = first.antigravityDestination;
    seedPriorAntigravityRelease(agDestination, {
      version: '1.0.0',
      staleFiles: { 'lib/obsolete-parent/obsolete-child/stale.txt': 'stale\n' },
    });
    const obsoleteParent = path.join(agDestination, 'lib', 'obsolete-parent');
    const obsoleteChild = path.join(obsoleteParent, 'obsolete-child');

    let sawBusy = false;
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(agDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (!sawBusy && path.resolve(String(target)) === path.resolve(obsoleteChild)) {
        sawBusy = true;
        original(obsoleteChild);
        original(obsoleteParent);
        throw Object.assign(new Error('obsolete dir raced EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    const upgraded = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      antigravity: true,
      log() {},
      liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
    });
    unhookRmdir();
    unhookRename();

    assert.equal(sawBusy, true);
    assert.equal(upgraded.antigravityInPlaceReplaced, true);
    assert.equal(fs.existsSync(obsoleteParent), false);
  }

  // 2a & 2b. removeStageInPlace catch refuses symlinked parent or symlinked destination on EBUSY before calling directoryHasOnlyEmptySubdirs.
  for (const kind of ['parent', 'destination']) {
    const { homeDir } = installerFixture(t);
    const agPluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    const agDestination = path.join(agPluginsDir, PLUGIN_NAME);
    const sidecarPath = path.join(homeDir, '.gemini', 'config', 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
    const outsideDir = path.join(homeDir, `outside-ag-remove-stage-${kind}`);
    fs.mkdirSync(path.join(outsideDir, PLUGIN_NAME), { recursive: true });

    let inRollback = false;
    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookLink = hookFs(t, 'linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(sidecarPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated sidecar publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookRename = hookFs(t, 'renameSync', original => (from, to) => {
      if (inRollback && path.resolve(String(from)) === path.resolve(agDestination)) {
        throw Object.assign(new Error('locked destination forces undoInPlace remove'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs(t, 'rmdirSync', original => target => {
      if (inRollback && !sawBusy && path.resolve(String(target)) === path.resolve(agDestination)) {
        sawBusy = true;
        if (kind === 'parent') {
          fs.renameSync(agPluginsDir, path.join(homeDir, `relocated-ag-remove-stage-${kind}`));
          fs.symlinkSync(outsideDir, agPluginsDir, linkType);
        } else {
          original(agDestination);
          fs.symlinkSync(outsideDir, agDestination, linkType);
        }
        throw Object.assign(new Error('removeStageInPlace root EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs(t, 'readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(agDestination)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: {},
        codex: false,
        claude: false,
        antigravity: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /Rollback could not finish/.test(error.message) &&
        (kind === 'parent' ? /Refusing to traverse symbolic link\./ : /Refusing to replace a symbolic link\./).test(error.message),
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();
    unhookLink();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, `removeStageInPlace catch (${kind}) must not call directoryHasOnlyEmptySubdirs through a link`);
  }
});
