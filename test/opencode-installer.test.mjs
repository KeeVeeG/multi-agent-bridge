import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, opencodeStageKind, PLUGIN_NAME, prepareInstallation } from '../scripts/install.mjs';
import { opencodeMcpServerEntry, PORTABLE_RUNTIME_FILES } from '../scripts/manifests.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(repoRoot, 'work');

function installerFixture(t) {
  fs.mkdirSync(workDir, { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(workDir, 'oc-installer-'));
  t.after(() => {
    const resolved = fs.realpathSync(homeDir);
    const relative = path.relative(fs.realpathSync(workDir), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('oc-installer-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    const timer = setTimeout(() => finish(new Error(`Staged OpenCode MCP startup timed out`)), 15_000);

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
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'opencode', version: '2.5.0' } },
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

test('opencodeMcpServerEntry produces verified OpenCode v2.5 schema and rejects secrets or invalid paths', () => {
  const winEntry = opencodeMcpServerEntry({
    mcpScriptPath: 'C:\\Users\\Alice\\.config\\opencode\\multi-agent-bridge\\scripts\\mcp.mjs',
    env: {
      MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', // forced to 'opencode'
      MULTI_AGENT_BRIDGE_STATE_DIR: 'C:\\Users\\Alice\\.local\\share\\multi-agent-bridge',
      MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:4096',
      MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'opencode',
    },
  });
  assert.deepEqual(winEntry, {
    type: 'local',
    command: ['node', 'C:/Users/Alice/.config/opencode/multi-agent-bridge/scripts/mcp.mjs'],
    environment: {
      MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
      MULTI_AGENT_BRIDGE_STATE_DIR: 'C:\\Users\\Alice\\.local\\share\\multi-agent-bridge',
      MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:4096',
      MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'opencode',
    },
    codemode: false,
    protocol: 'legacy',
  });
  assert.equal(winEntry.command[1].includes('\\'), false);

  const macEntry = opencodeMcpServerEntry({
    mcpScriptPath: '/Users/alice/.config/opencode/multi-agent-bridge/scripts/mcp.mjs',
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: '/Users/alice/.local/share/multi-agent-bridge' },
  });
  assert.deepEqual(macEntry.command, ['node', '/Users/alice/.config/opencode/multi-agent-bridge/scripts/mcp.mjs']);
  assert.equal(macEntry.environment.MULTI_AGENT_BRIDGE_CLIENT, 'opencode');

  // Rejects relative paths, UNC paths, Windows drive-relative paths, template expansions, and secrets
  for (const invalidPath of [
    'scripts/mcp.mjs',
    './scripts/mcp.mjs',
    '\\\\attacker\\share\\mcp.mjs',
    '//attacker/share/mcp.mjs',
    '\\foo\\mcp.mjs',
    'C:foo\\mcp.mjs',
    '/tmp/${SECRET}/mcp.mjs',
  ]) {
    assert.throws(() => opencodeMcpServerEntry({ mcpScriptPath: invalidPath }), /absolute/, `must reject ${invalidPath}`);
  }
  for (const forbidden of [
    { MULTI_AGENT_BRIDGE_CLIENT: 'claude' },
    { MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: 'secret-value' },
    { OPENCODE_SERVER_PASSWORD: 'secret-value' },
    { MULTI_AGENT_BRIDGE_STATE_DIR: '${HOME}/state' },
  ]) {
    assert.throws(
      () => opencodeMcpServerEntry({ mcpScriptPath: '/tmp/mcp.mjs', env: forbidden }),
      /nonsecret bridge configuration/,
    );
  }
});

test('install.mjs --opencode fresh install creates opencode.json, stages standalone runtime & skill, and boots MCP after source removal', async t => {
  const { homeDir } = installerFixture(t);
  const pinnedStateDir = path.join(homeDir, 'shared-state');
  const logs = [];

  // Copy source to a disposable folder, stage from it, then delete the source copy to prove standalone execution.
  const tempSource = path.join(homeDir, 'disposable-source');
  for (const relative of PORTABLE_RUNTIME_FILES) {
    const target = path.join(tempSource, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, relative), target);
  }

  const prepared = prepareInstallation({
    sourceRoot: tempSource,
    homeDir,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir },
    codex: false,
    claude: false,
    antigravity: false,
    opencode: true,
    log: line => logs.push(line),
  });

  // Delete the disposable source checkout completely before verifying staged MCP startup.
  fs.rmSync(tempSource, { recursive: true, force: true });

  const configDir = path.join(homeDir, '.config', 'opencode');
  const runtimeDir = path.join(configDir, PLUGIN_NAME);
  const skillPath = path.join(configDir, 'skills', 'bridge', 'SKILL.md');
  const configPath = path.join(configDir, 'opencode.json');

  assert.equal(prepared.opencode, true);
  assert.equal(prepared.codex, false);
  assert.equal(prepared.claude, false);
  assert.equal(prepared.antigravity, false);
  assert.equal(prepared.opencodeConfigDir, configDir);
  assert.equal(prepared.opencodeDestination, runtimeDir);
  assert.equal(prepared.opencodeSkillPath, skillPath);
  assert.equal(prepared.opencodeConfigPath, configPath);
  assert.equal(prepared.opencodeConfigSkippedPath, null);
  assert.equal(prepared.opencodeManualConfigSnippet, null);

  // Required runtime files staged, Claude-only hooks excluded
  for (const rel of [
    'config/plugin-source.json',
    'config/mcp-source.json',
    'package.json',
    'scripts/mcp.mjs',
    'lib/provider-ids.mjs',
    'lib/providers/opencode/index.mjs',
    'lib/providers/opencode/service.mjs',
    'lib/providers/opencode/client.mjs',
    'lib/providers/opencode/caller.mjs',
    'lib/providers/opencode/binary.mjs',
    'ui/bridge.html',
    'assets/bridge.svg',
  ]) {
    assert.equal(fs.existsSync(path.join(runtimeDir, rel)), true, `missing staged OpenCode file ${rel}`);
  }
  assert.equal(fs.existsSync(path.join(runtimeDir, 'hooks', 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'hooks', 'receive.js')), false);

  // Bridge skill staged with valid frontmatter
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*bridge\r?\ndescription:\s*.+\r?\n---/m);
  assert.match(skillText, /"opencode"/);

  // Fresh opencode.json includes default $schema and exact v2.5 mcp.servers["multi-agent-bridge"] entry
  const ocConfig = readJson(configPath);
  assert.equal(ocConfig.$schema, 'https://opencode.ai/config.json');
  const server = ocConfig.mcp.servers[PLUGIN_NAME];
  assert.equal(server.type, 'local');
  assert.deepEqual(server.command, ['node', `${runtimeDir.replace(/\\/g, '/')}/scripts/mcp.mjs`]);
  assert.equal(server.environment.MULTI_AGENT_BRIDGE_CLIENT, 'opencode');
  assert.equal(server.environment.MULTI_AGENT_BRIDGE_STATE_DIR, pinnedStateDir);
  assert.equal(server.environment.MULTI_AGENT_BRIDGE_INSTALL_ROOT, runtimeDir);
  assert.equal(server.codemode, false);
  assert.equal(server.protocol, 'legacy');

  // Staged scripts/mcp.mjs boots standalone from an unrelated cwd and answers initialize + tools/list
  const unrelatedCwd = path.join(homeDir, 'unrelated-workspace');
  fs.mkdirSync(unrelatedCwd, { recursive: true });
  const startup = await probeMcpStartup(process.execPath, server.command.slice(1), {
    cwd: unrelatedCwd,
    env: {
      ...server.environment,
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
});

test('install.mjs --opencode preserves v1/v2 MCP entries and user keys, migrates legacy flat key, and preserves $schema behavior', async t => {
  // Case 1: Custom $schema, provider/plugin keys, v1 flat mcp.<other>, v2 mcp.servers.<other>, and legacy flat mcp["multi-agent-bridge"]
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const configPath = path.join(configDir, 'opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      $schema: 'https://custom.example/opencode.schema.json',
      model: 'anthropic/claude-sonnet-4-5',
      provider: { anthropic: { options: { timeout: 60000 } } },
      plugin: ['my-custom-plugin'],
      mcp: {
        'legacy-v1-server': { type: 'local', command: ['npx', 'some-v1-server'] },
        [PLUGIN_NAME]: { type: 'local', command: ['node', '/old/legacy/mcp.mjs'] },
        servers: {
          'existing-v2-server': { type: 'remote', url: 'https://mcp.example.com' },
        },
      },
    }, null, 2) + '\n');

    const logs = [];
    await main(['--opencode'], {
      homeDir,
      env: {},
      log: line => logs.push(line),
      execute() { assert.fail('--opencode must not invoke claude or codex CLIs'); },
    });

    const updated = readJson(configPath);
    assert.equal(updated.$schema, 'https://custom.example/opencode.schema.json', 'existing $schema must be preserved');
    assert.equal(updated.model, 'anthropic/claude-sonnet-4-5');
    assert.deepEqual(updated.provider, { anthropic: { options: { timeout: 60000 } } });
    assert.deepEqual(updated.plugin, ['my-custom-plugin']);
    assert.deepEqual(updated.mcp['legacy-v1-server'], { type: 'local', command: ['npx', 'some-v1-server'] }, 'unrelated v1 flat entry preserved');
    assert.equal(Object.hasOwn(updated.mcp, PLUGIN_NAME), false, 'duplicate legacy flat multi-agent-bridge key must be removed');
    assert.deepEqual(updated.mcp.servers['existing-v2-server'], { type: 'remote', url: 'https://mcp.example.com' }, 'existing v2 server preserved');
    assert.equal(updated.mcp.servers[PLUGIN_NAME].type, 'local');
    assert.equal(updated.mcp.servers[PLUGIN_NAME].codemode, false);
    assert.equal(updated.mcp.servers[PLUGIN_NAME].protocol, 'legacy');
    assert.match(logs.join('\n'), /opencode service restart/);
  }

  // Case 2: Existing opencode.json without $schema must not have $schema injected
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const configPath = path.join(configDir, 'opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ model: 'openai/gpt-5' }, null, 2) + '\n');

    await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    const updated = readJson(configPath);
    assert.equal(Object.hasOwn(updated, '$schema'), false, 'must not inject $schema into pre-existing opencode.json');
    assert.equal(updated.model, 'openai/gpt-5');
    assert.equal(updated.mcp.servers[PLUGIN_NAME].type, 'local');
  }
});

test('install.mjs --opencode handles commented opencode.jsonc non-destructively and updates strict-JSON opencode.jsonc cleanly', async t => {
  // Case 1: Commented / trailing-comma opencode.jsonc left byte-identical; runtime & skill staged; exact snippet printed
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const jsoncPath = path.join(configDir, 'opencode.jsonc');
    const jsonPath = path.join(configDir, 'opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    const rawJsonc = [
      '// User OpenCode configuration with comments and trailing commas',
      '{',
      '  "model": "anthropic/claude-sonnet-4-5",',
      '  /* keep my existing server */',
      '  "mcp": {',
      '    "servers": {',
      '      "other": { "type": "remote", "url": "https://example.invalid", },',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(jsoncPath, rawJsonc);

    const logs = [];
    const prepared = await main(['--opencode'], {
      homeDir,
      env: {},
      log: line => logs.push(line),
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    assert.equal(fs.readFileSync(jsoncPath, 'utf8'), rawJsonc, 'commented opencode.jsonc must remain byte-for-byte untouched');
    assert.equal(fs.existsSync(jsonPath), false, 'must not create competing opencode.json when commented opencode.jsonc exists');
    assert.equal(fs.existsSync(path.join(prepared.opencodeDestination, 'scripts', 'mcp.mjs')), true, 'runtime must still be staged');
    assert.equal(fs.existsSync(prepared.opencodeSkillPath), true, 'bridge skill must still be staged');
    assert.equal(prepared.opencodeConfigPath, null);
    assert.equal(prepared.opencodeConfigSkippedPath, jsoncPath);
    assert.ok(prepared.opencodeManualConfigSnippet);

    const snippet = JSON.parse(prepared.opencodeManualConfigSnippet);
    assert.equal(snippet.mcp.servers[PLUGIN_NAME].type, 'local');
    assert.equal(snippet.mcp.servers[PLUGIN_NAME].codemode, false);
    assert.equal(snippet.mcp.servers[PLUGIN_NAME].protocol, 'legacy');
    assert.equal(snippet.mcp.servers[PLUGIN_NAME].environment.MULTI_AGENT_BRIDGE_CLIENT, 'opencode');
    const output = logs.join('\n');
    assert.match(output, /opencode\.jsonc/);
    assert.ok(logs.includes(prepared.opencodeManualConfigSnippet), 'installer must print the exact JSON snippet separately');
    assert.ok(logs.every(line => line === prepared.opencodeManualConfigSnippet || !line.includes(homeDir)));
  }

  // Case 2: Strict valid JSON inside opencode.jsonc (no opencode.json) is updated safely in place
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const jsoncPath = path.join(configDir, 'opencode.jsonc');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(jsoncPath, JSON.stringify({ model: 'openai/gpt-5' }, null, 2) + '\n');

    const prepared = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    assert.equal(prepared.opencodeConfigPath, jsoncPath);
    assert.equal(prepared.opencodeConfigSkippedPath, null);
    assert.equal(fs.existsSync(path.join(configDir, 'opencode.json')), false);
    const updated = readJson(jsoncPath);
    assert.equal(updated.model, 'openai/gpt-5');
    assert.equal(updated.mcp.servers[PLUGIN_NAME].type, 'local');
  }
});

test('install.mjs supports --opencode combinable flags, --help, custom XDG/OPENCODE_CONFIG_DIR, --prepare-only, and --all auto-detection', async t => {
  // --help documents --opencode
  {
    const helpLogs = [];
    await main(['--help'], { homeDir: workDir, env: {}, log: line => helpLogs.push(line) });
    assert.match(helpLogs.join('\n'), /--opencode/);
  }

  // Combined flags & rejection of --all mix / duplicates
  {
    const { homeDir } = installerFixture(t);
    const claudeOc = await main(['--claude', '--opencode', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.deepEqual(
      { claude: claudeOc.claude, codex: claudeOc.codex, antigravity: claudeOc.antigravity, opencode: claudeOc.opencode },
      { claude: true, codex: false, antigravity: false, opencode: true },
    );
    assert.equal(fs.existsSync(claudeOc.opencodeConfigPath), true);
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'settings.json')), false, '--prepare-only must not touch Claude permissions');

    const { homeDir: homeDir2 } = installerFixture(t);
    const agOc = await main(['--antigravity', '--opencode'], {
      homeDir: homeDir2,
      env: {},
      log() {},
      execute() { assert.fail('--antigravity --opencode must not invoke claude/codex CLIs'); },
    });
    assert.deepEqual(
      { claude: agOc.claude, codex: agOc.codex, antigravity: agOc.antigravity, opencode: agOc.opencode },
      { claude: false, codex: false, antigravity: true, opencode: true },
    );
    assert.equal(fs.existsSync(path.join(agOc.antigravityDestination, 'plugin.json')), true);
    assert.equal(fs.existsSync(agOc.opencodeConfigPath), true);

    await assert.rejects(
      main(['--all', '--opencode', '--prepare-only'], { homeDir: homeDir2, env: {}, log() {} }),
      /Cannot combine --all/,
    );
    await assert.rejects(
      main(['--opencode', '--opencode', '--prepare-only'], { homeDir: homeDir2, env: {}, log() {} }),
      /Duplicate option/,
    );
  }

  // Custom OPENCODE_CONFIG_DIR
  {
    const { homeDir } = installerFixture(t);
    const customConfig = path.join(homeDir, 'custom-oc-config');
    const prepared = await main(['--opencode', '--prepare-only'], {
      homeDir,
      env: { OPENCODE_CONFIG_DIR: customConfig },
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.opencodeConfigDir, customConfig);
    assert.equal(fs.existsSync(path.join(customConfig, 'opencode.json')), true);
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode')), false);
  }

  // --all auto-detection: absent -> skipped
  {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.opencode, false);
    assert.equal(prepared.opencodeDestination, null);
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode')), false);
  }

  // --all auto-detection: ~/.config as regular file must not crash --all
  {
    const { homeDir } = installerFixture(t);
    fs.writeFileSync(path.join(homeDir, '.config'), 'not a directory');
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.opencode, false);
    assert.equal(fs.existsSync(path.join(prepared.destination, 'package.json')), true);
  }

  // --all auto-detection: ~/.config/opencode present -> included automatically
  {
    const { homeDir } = installerFixture(t);
    fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.opencode, true);
    assert.equal(fs.existsSync(prepared.opencodeConfigPath), true);
  }

  // --all auto-detection: only ~/.local/state/opencode/service.json present -> included automatically
  {
    const { homeDir } = installerFixture(t);
    const stateDir = path.join(homeDir, '.local', 'state', 'opencode');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:4096', pid: 1234, version: '2.5.0' }));
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.opencode, true);
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode', 'opencode.json')), true);
  }
});

test('OpenCode upgrade/re-install is idempotent and failures roll back runtime, skill, and opencode.json cleanly', async t => {
  // 1. Fresh --claude --opencode failure during Claude CLI rolls back OpenCode completely
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const runtimeDir = path.join(configDir, PLUGIN_NAME);
    const skillPath = path.join(configDir, 'skills', 'bridge', 'SKILL.md');
    const configPath = path.join(configDir, 'opencode.json');

    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure');
          return '[]';
        },
      }),
      /claude plugin install failed/,
    );
    assert.equal(fs.existsSync(runtimeDir), false, 'fresh OpenCode runtime must be rolled back');
    assert.equal(fs.existsSync(skillPath), false, 'fresh OpenCode skill must be rolled back');
    assert.equal(fs.existsSync(configPath), false, 'fresh opencode.json must be rolled back');

    // Subsequent --opencode retry succeeds cleanly
    const retry = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });
    assert.equal(fs.existsSync(retry.opencodeConfigPath), true);
    assert.equal(fs.existsSync(retry.opencodeSkillPath), true);
  }

  // 2. Re-install idempotency, backup pruning, and upgrade rollback restoring prior opencode.json & skill
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const second = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    assert.equal(second.opencodeDestination, first.opencodeDestination);
    assert.equal(second.opencodeConfigBackup, null, 'unchanged opencode.json needs no rewrite or backup');
    assert.equal(second.opencodeSkillBackup, null, 'unchanged SKILL.md needs no rewrite or backup');

    await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const backups = fs.readdirSync(first.opencodeConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`));
    assert.equal(backups.length, 1, 'identical OpenCode runtime backups should be pruned to one');

    // Simulate prior custom opencode.json and prior skill, then fail during --claude --opencode
    const priorConfig = JSON.stringify({ model: 'prior-model', mcp: { servers: {} } }, null, 2) + '\n';
    const priorSkill = '---\nname: bridge\ndescription: Prior custom skill.\n---\n';
    fs.writeFileSync(first.opencodeConfigPath, priorConfig);
    fs.writeFileSync(first.opencodeSkillPath, priorSkill);

    await assert.rejects(
      main(['--claude', '--opencode'], {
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
    assert.equal(fs.readFileSync(first.opencodeConfigPath, 'utf8'), priorConfig, 'prior opencode.json must be restored');
    assert.equal(fs.readFileSync(first.opencodeSkillPath, 'utf8'), priorSkill, 'prior SKILL.md must be restored');
    assert.equal(fs.existsSync(path.join(first.opencodeDestination, 'scripts', 'mcp.mjs')), true, 'prior runtime remains intact');
  }

  // 3. prepareInstallation rollback when opencode.json write fails after runtime & skill staging
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    // Unmarked .multi-agent-bridge-backups causes writeTextAtomic for opencode.json to fail post-staging.
    fs.mkdirSync(path.join(configDir, '.multi-agent-bridge-backups'), { recursive: true });

    assert.throws(
      () => prepareInstallation({ homeDir, env: {}, codex: false, claude: false, antigravity: false, opencode: true, log() {} }),
      /not installer-owned/,
    );
    assert.equal(fs.existsSync(path.join(configDir, PLUGIN_NAME)), false, 'runtime stage must be rolled back');
    assert.equal(fs.existsSync(path.join(configDir, 'skills', 'bridge', 'SKILL.md')), false, 'skill must be rolled back');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'rollback must leave no .stage-* directories behind',
    );
  }
});

test('OpenCode installer refuses symlinks, unmanaged directories, malformed opencode.json, and never pins secrets', async t => {
  // 1. Symlinked staging destination refused (directory junction on Windows, dir symlink on macOS)
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const outside = path.join(homeDir, 'outside-target');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(configDir, PLUGIN_NAME), process.platform === 'win32' ? 'junction' : 'dir');

    await assert.rejects(
      main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /symbolic link/,
    );
    assert.equal(fs.existsSync(path.join(configDir, 'opencode.json')), false);
  }

  // 2. Symlinked opencode.json refused (when OS permits file symlinks)
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const outsideFile = path.join(homeDir, 'outside-opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(outsideFile, '{"keep":true}\n');
    let linked = false;
    try {
      fs.symlinkSync(outsideFile, path.join(configDir, 'opencode.json'), 'file');
      linked = true;
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    }
    if (linked) {
      await assert.rejects(
        main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
        /symbolic link/,
      );
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), '{"keep":true}\n');
    }
  }

  // 3. Unmanaged <opencodeConfigDir>/multi-agent-bridge refused without touching opencode.json
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const unmanaged = path.join(configDir, PLUGIN_NAME);
    fs.mkdirSync(unmanaged, { recursive: true });
    fs.writeFileSync(path.join(unmanaged, 'notes.txt'), 'keep me');

    await assert.rejects(
      main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /not a verified installer stage/,
    );
    assert.equal(fs.readFileSync(path.join(unmanaged, 'notes.txt'), 'utf8'), 'keep me');
    assert.equal(fs.existsSync(path.join(configDir, 'opencode.json')), false);
  }

  // 4. Malformed opencode.json fails closed before staging anything
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'opencode.json'), '{ malformed json');

    await assert.rejects(
      main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /Cannot read valid JSON/,
    );
    assert.equal(fs.existsSync(path.join(configDir, PLUGIN_NAME)), false);
    assert.equal(fs.existsSync(path.join(configDir, 'skills')), false);
  }

  // 5. Failed preflight (bad OpenCode URL, legacy env, ${...}) never creates ~/.config/opencode
  for (const [label, makeEnv] of [
    ['non-loopback OpenCode URL', () => ({ MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://example.com:4096' })],
    ['credential-bearing OpenCode URL', () => ({ MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://user:pass@127.0.0.1:4096' })],
    ['legacy env var', () => ({ CLAUDE_CODEX_BRIDGE_STATE_DIR: '/tmp/legacy' })],
    ['${...} stateDir', homeDir => ({ MULTI_AGENT_BRIDGE_STATE_DIR: path.join(homeDir, '${SECRET}', 'state') })],
  ]) {
    const { homeDir } = installerFixture(t);
    const dotConfig = path.join(homeDir, '.config');
    await assert.rejects(
      main(['--opencode'], { homeDir, env: makeEnv(homeDir), log() {}, execute() { assert.fail('must not run CLIs'); } }),
      undefined,
      `expected --opencode preflight failure for ${label}`,
    );
    assert.equal(fs.existsSync(path.join(dotConfig, 'opencode')), false, `failed preflight (${label}) must not create ~/.config/opencode`);
  }

  // 6. Never pins MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD or OPENCODE_SERVER_PASSWORD while pinning nonsecret OpenCode vars
  {
    const { homeDir } = installerFixture(t);
    const secretA = 'SUPER_SECRET_BRIDGE_OC_PASS_12345';
    const secretB = 'SUPER_SECRET_OPENCODE_SERVER_PASS_67890';
    const customServiceFile = path.join(homeDir, 'custom-service.json');
    const customBin = path.join(homeDir, 'bin', 'opencode');
    const prepared = await main(['--opencode'], {
      homeDir,
      env: {
        MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:4096',
        MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: customServiceFile,
        MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'custom-user',
        MULTI_AGENT_BRIDGE_OPENCODE_BIN: customBin,
        MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: secretA,
        OPENCODE_SERVER_PASSWORD: secretB,
      },
      log() {},
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    const configText = fs.readFileSync(prepared.opencodeConfigPath, 'utf8');
    const mcpSourceText = fs.readFileSync(path.join(prepared.opencodeDestination, 'config', 'mcp-source.json'), 'utf8');
    for (const [label, text] of [['opencode.json', configText], ['config/mcp-source.json', mcpSourceText]]) {
      assert.equal(text.includes(secretA), false, `${label} must never contain MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD value`);
      assert.equal(text.includes(secretB), false, `${label} must never contain OPENCODE_SERVER_PASSWORD value`);
      assert.doesNotMatch(text, /PASSWORD/i, `${label} must never contain any PASSWORD key`);
    }

    const ocConfig = JSON.parse(configText);
    const ocEnv = ocConfig.mcp.servers[PLUGIN_NAME].environment;
    assert.equal(ocEnv.MULTI_AGENT_BRIDGE_OPENCODE_URL, 'http://127.0.0.1:4096');
    assert.equal(ocEnv.MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE, path.resolve(customServiceFile));
    assert.equal(ocEnv.MULTI_AGENT_BRIDGE_OPENCODE_USERNAME, 'custom-user');
    assert.equal(ocEnv.MULTI_AGENT_BRIDGE_OPENCODE_BIN, path.resolve(customBin));
  }
});

test('Wave 2 security: OPENCODE_CONFIG_DIR fails closed on relative/UNC paths, closes symlink ancestor & lowercase xdg_config_home gaps, rejects UNC service/bin env vars, and defers lock dir creation until preflights succeed', async t => {
  // 1. Relative and UNC OPENCODE_CONFIG_DIR fail closed and leave ~/.config/opencode untouched (both --opencode and --all)
  for (const badConfigDir of ['./isolated-oc', '\\\\attacker\\share\\oc', '//attacker/share/oc', '/tmp/${SECRET}/oc']) {
    const { homeDir } = installerFixture(t);
    const realDefaultDir = path.join(homeDir, '.config', 'opencode');
    const realConfigPath = path.join(realDefaultDir, 'opencode.json');
    fs.mkdirSync(realDefaultDir, { recursive: true });
    const sentinel = '{"model":"do-not-touch"}\n';
    fs.writeFileSync(realConfigPath, sentinel);

    await assert.rejects(
      main(['--opencode'], { homeDir, env: { OPENCODE_CONFIG_DIR: badConfigDir }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /OPENCODE_CONFIG_DIR must be a local absolute path/,
      `--opencode must fail closed on OPENCODE_CONFIG_DIR=${badConfigDir}`,
    );
    await assert.rejects(
      main(['--all', '--prepare-only'], { homeDir, env: { OPENCODE_CONFIG_DIR: badConfigDir }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /OPENCODE_CONFIG_DIR must be a local absolute path/,
      `--all must fail closed on OPENCODE_CONFIG_DIR=${badConfigDir}`,
    );
    assert.equal(fs.readFileSync(realConfigPath, 'utf8'), sentinel, '~/.config/opencode/opencode.json must remain untouched');
    assert.equal(fs.existsSync(path.join(realDefaultDir, PLUGIN_NAME)), false);
  }

  // 2. Lowercase xdg_config_home on Windows (and XDG_CONFIG_HOME on POSIX) pointing to a junction/symlink is refused
  {
    const { homeDir } = installerFixture(t);
    const outsideTarget = path.join(homeDir, 'outside-xdg-target');
    const linkedXdg = path.join(homeDir, 'linked-xdg');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, linkedXdg, process.platform === 'win32' ? 'junction' : 'dir');
    const envKey = process.platform === 'win32' ? 'xdg_config_home' : 'XDG_CONFIG_HOME';

    await assert.rejects(
      main(['--opencode'], { homeDir, env: { [envKey]: linkedXdg }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /symbolic link/,
    );
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must never write through symlinked/junctioned XDG_CONFIG_HOME');
  }

  // 3. Symlinked/junctioned parent directory via OPENCODE_CONFIG_DIR (both inside and outside homeDir) is refused
  {
    const { homeDir } = installerFixture(t);
    const outsideTarget = path.join(homeDir, 'outside-parent-target');
    const linkedParent = path.join(homeDir, 'linked-parent');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');

    await assert.rejects(
      main(['--opencode'], {
        homeDir,
        env: { OPENCODE_CONFIG_DIR: path.join(linkedParent, 'opencode') },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
      }),
      /symbolic link/,
    );
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must never write through symlinked parent under homeDir');

    // Also test linked parent OUTSIDE homeDir (under another sibling fixture dir)
    const { homeDir: separateHome } = installerFixture(t);
    await assert.rejects(
      main(['--opencode'], {
        homeDir: separateHome,
        env: { OPENCODE_CONFIG_DIR: path.join(linkedParent, 'opencode') },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
      }),
      /symbolic link/,
    );
    assert.deepEqual(fs.readdirSync(outsideTarget), [], 'must never write through symlinked parent outside homeDir');
  }

  // 4. UNC and relative MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE / MULTI_AGENT_BRIDGE_OPENCODE_BIN are rejected fail-closed
  for (const [key, value] of [
    ['MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', '\\\\attacker\\share\\service.json'],
    ['MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', '//attacker/share/service.json'],
    ['MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', './relative/service.json'],
    ['MULTI_AGENT_BRIDGE_OPENCODE_BIN', '\\\\attacker\\share\\opencode.exe'],
    ['MULTI_AGENT_BRIDGE_OPENCODE_BIN', '//attacker/share/opencode'],
    ['MULTI_AGENT_BRIDGE_OPENCODE_BIN', 'relative/opencode'],
  ]) {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--opencode'], { homeDir, env: { [key]: value }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /local absolute path/,
      `must reject ${key}=${value}`,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode')), false);
  }

  // 5. Failed --claude --opencode preflight (e.g. claude --version fails) never creates ~/.config/opencode or fools future --all
  {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--claude', '--opencode'], {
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
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode')), false, 'failed preflight must not create ~/.config/opencode');
    const allPrepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(allPrepared.opencode, false, 'failed --claude --opencode preflight must not fool future --all auto-detection');
  }
});

test('Wave 2 JSONC & dual-config handling: commented opencode.json skips cleanly in --all, opencode.jsonc takes precedence over opencode.json, corrupt JSONC fails closed, and disabled: true is preserved', async t => {
  // 1. Commented opencode.json (with URL // inside string and trailing commas) returns skip-jsonc cleanly without aborting --all
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const jsonPath = path.join(configDir, 'opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    const commentedJson = [
      '// OpenCode config with comments and trailing commas in opencode.json',
      '{',
      '  "model": "anthropic/claude-sonnet-4-5",',
      '  "mcp": {',
      '    "servers": {',
      '      /* preserve remote server whose URL contains // and /* */',
      '      "remote": { "type": "remote", "url": "https://mcp.example.invalid/a//b/*c*/", },',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(jsonPath, commentedJson);

    const logs = [];
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log: line => logs.push(line),
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });

    assert.equal(prepared.opencode, true);
    assert.equal(prepared.opencodeConfigPath, null);
    assert.equal(prepared.opencodeConfigSkippedPath, jsonPath);
    assert.ok(prepared.opencodeManualConfigSnippet);
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), commentedJson, 'commented opencode.json must remain byte-identical');
    assert.equal(fs.existsSync(path.join(prepared.opencodeDestination, 'scripts', 'mcp.mjs')), true);
    assert.equal(fs.existsSync(prepared.opencodeSkillPath), true);
    assert.equal(fs.existsSync(path.join(prepared.destination, 'package.json')), true, '--all must complete Claude/Codex staging too');
    assert.ok(logs.join('\n').includes(prepared.opencodeManualConfigSnippet));
  }

  // 2. Truly corrupt opencode.jsonc (broken syntax or unterminated block comment) fails closed
  for (const corrupt of ['{ broken', '/* unterminated\n{"model":"x"}', '// array is not an object\n[1, 2,]']) {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'opencode.jsonc'), corrupt);
    await assert.rejects(
      main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /Cannot read valid JSON/,
    );
    assert.equal(fs.existsSync(path.join(configDir, PLUGIN_NAME)), false);
  }

  // 3. Both opencode.json + commented opencode.jsonc present -> does NOT write shadowed opencode.json; preserves both & emits snippet with precedence note
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const jsonPath = path.join(configDir, 'opencode.json');
    const jsoncPath = path.join(configDir, 'opencode.jsonc');
    fs.mkdirSync(configDir, { recursive: true });
    const rawJson = JSON.stringify({ model: 'from-json', mcp: { servers: {} } }, null, 2) + '\n';
    const rawJsonc = '// Higher precedence JSONC\n{\n  "model": "from-jsonc",\n}\n';
    fs.writeFileSync(jsonPath, rawJson);
    fs.writeFileSync(jsoncPath, rawJsonc);

    const logs = [];
    const prepared = await main(['--opencode'], {
      homeDir,
      env: {},
      log: line => logs.push(line),
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    assert.equal(prepared.opencodeConfigPath, null);
    assert.equal(prepared.opencodeConfigSkippedPath, jsoncPath);
    assert.equal(prepared.opencodeConfigShadowedPath, jsonPath);
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), rawJson, 'shadowed opencode.json must NOT be silently modified');
    assert.equal(fs.readFileSync(jsoncPath, 'utf8'), rawJsonc, 'commented opencode.jsonc must remain untouched');
    const output = logs.join('\n');
    assert.match(output, /higher precedence/i);
    assert.ok(output.includes(prepared.opencodeManualConfigSnippet));
  }

  // 4. Both opencode.json + strict JSON opencode.jsonc present -> updates higher-precedence opencode.jsonc and warns on stale opencode.json entry
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const jsonPath = path.join(configDir, 'opencode.json');
    const jsoncPath = path.join(configDir, 'opencode.jsonc');
    fs.mkdirSync(configDir, { recursive: true });
    const rawJson = JSON.stringify({
      model: 'from-json',
      mcp: { [PLUGIN_NAME]: { type: 'local', command: ['node', '/stale/mcp.mjs'] } },
    }, null, 2) + '\n';
    const rawJsonc = JSON.stringify({ model: 'from-jsonc' }, null, 2) + '\n';
    fs.writeFileSync(jsonPath, rawJson);
    fs.writeFileSync(jsoncPath, rawJsonc);

    const logs = [];
    const prepared = await main(['--opencode'], {
      homeDir,
      env: {},
      log: line => logs.push(line),
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    assert.equal(prepared.opencodeConfigPath, jsoncPath, 'must update higher-precedence opencode.jsonc');
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), rawJson, 'lower-precedence opencode.json stays untouched');
    const updatedJsonc = readJson(jsoncPath);
    assert.equal(updatedJsonc.model, 'from-jsonc');
    assert.equal(updatedJsonc.mcp.servers[PLUGIN_NAME].type, 'local');
    assert.ok(prepared.opencodeConfigWarnings.length >= 1, 'should warn about stale entry in opencode.json');
    assert.match(logs.join('\n'), /higher precedence/i);
    assert.ok(logs.every(line => !line.includes(homeDir)));
  }

  // 5. Existing disabled: true (and legacy enabled: false) is preserved on reinstall instead of re-enabling
  for (const [label, initialMcp] of [
    ['v2 disabled: true', { servers: { [PLUGIN_NAME]: { type: 'local', command: ['node', '/old/mcp.mjs'], disabled: true } } }],
    ['v2 legacy enabled: false', { servers: { [PLUGIN_NAME]: { type: 'local', command: ['node', '/old/mcp.mjs'], enabled: false } } }],
    ['v1 flat enabled: false', { [PLUGIN_NAME]: { type: 'local', command: ['node', '/old/mcp.mjs'], enabled: false } }],
  ]) {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const configPath = path.join(configDir, 'opencode.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ model: 'openai/gpt-5', mcp: initialMcp }, null, 2) + '\n');

    await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--opencode must not invoke CLIs'); },
    });

    const updated = readJson(configPath);
    assert.equal(updated.mcp.servers[PLUGIN_NAME].disabled, true, `${label}: must preserve disabled: true on reinstall`);
    assert.equal(Object.hasOwn(updated.mcp.servers[PLUGIN_NAME], 'enabled'), false);
    assert.equal(Object.hasOwn(updated.mcp, PLUGIN_NAME), false);
  }
});

test('OpenCode Windows live-upgrade fallback syncs in place under directory EBUSY and rolls back cleanly on late failure', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const ocDestination = first.opencodeDestination;
  const configDir = first.opencodeConfigDir;
  const currentVersion = readJson(path.join(repoRoot, 'package.json')).version;
  const currentMcp = fs.readFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), 'utf8');

  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const full = path.join(folder, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };

  const seedPriorOc = (version, priorMcp) => {
    for (const rel of ['config/plugin-source.json', 'package.json']) {
      const file = path.join(ocDestination, rel);
      const doc = readJson(file);
      doc.version = version;
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), priorMcp);
    fs.mkdirSync(path.join(ocDestination, 'lib', 'obsolete-oc'), { recursive: true });
    fs.writeFileSync(path.join(ocDestination, 'lib', 'obsolete-oc', 'stale.mjs'), 'export const stale = 1;\n');
    fs.rmSync(path.join(ocDestination, 'lib', 'diagnostics.mjs'), { force: true });
    rewriteOcMarker(ocDestination);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
  };

  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(String(from)) === path.resolve(ocDestination)) {
      throw Object.assign(new Error('simulated OpenCode dir EBUSY'), { code: 'EBUSY' });
    }
    return originalRename(from, to);
  };
  t.after(() => { fs.renameSync = originalRename; });

  // 1. Live in-place upgrade succeeds while ocDestination directory rename is persistently locked.
  const priorMcp = `${currentMcp}\n// prior opencode v1.0.0\n`;
  seedPriorOc('1.0.0', priorMcp);
  const logs = [];
  const upgraded = await main(['--opencode'], {
    homeDir,
    env: {},
    log: line => logs.push(line),
    execute() { assert.fail('must not run CLIs'); },
    liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
  });
  assert.equal(upgraded.opencodeInPlaceReplaced, true);
  assert.equal(opencodeStageKind(ocDestination), 'owned');
  assert.equal(readJson(path.join(ocDestination, 'package.json')).version, currentVersion);
  assert.equal(fs.readFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), 'utf8'), currentMcp);
  assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'diagnostics.mjs')), true);
  assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'obsolete-oc')), false);
  assert.match(logs.join('\n'), /updated in place while OpenCode was running/i);
  assert.deepEqual(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);

  // 2. Late --claude --opencode failure rolls back OpenCode in place when directory rename stays locked.
  const priorMcp2 = `${currentMcp}\n// prior opencode rollback\n`;
  seedPriorOc('1.0.1', priorMcp2);
  await assert.rejects(
    main(['--claude', '--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute(app, args) {
        if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure');
        return '[]';
      },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    }),
    error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
  );
  assert.equal(opencodeStageKind(ocDestination), 'owned');
  assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.1');
  assert.equal(fs.readFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), 'utf8'), priorMcp2);
  assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'obsolete-oc', 'stale.mjs')), true);
  assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'diagnostics.mjs')), false);
  assert.deepEqual(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
});

test('OpenCode R1 fixes: truncated backup rejection, locked empty subdirs & empty root recovery, case-only renames, and resilient undo/pruning', async t => {
  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const full = path.join(folder, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };

  const setOcVersion = (dir, version) => {
    for (const rel of ['config/plugin-source.json', 'package.json']) {
      const file = path.join(dir, rel);
      const doc = readJson(file);
      doc.version = version;
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
  };

  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. P1-1: snapshotDirectory copies .bridge-installed last, and opencodeStageKind rejects truncated backups.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    setOcVersion(ocDestination, '1.0.0');
    rewriteOcMarker(ocDestination);

    const copiedIntoBackup = [];
    let capturedBackupDir = null;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        capturedBackupDir = path.resolve(String(to));
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs('copyFileSync', original => (src, dst, mode) => {
      const resolvedDst = path.resolve(String(dst));
      if (capturedBackupDir && resolvedDst.startsWith(capturedBackupDir + path.sep)) {
        copiedIntoBackup.push(path.relative(capturedBackupDir, resolvedDst).split(path.sep).join('/'));
      }
      return original(src, dst, mode);
    });

    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    unhookCopy();
    unhookRename();

    assert.equal(copiedIntoBackup.at(-1), '.bridge-installed');
    const noMarker = path.join(homeDir, 'oc-truncated-no-marker');
    fs.cpSync(upgraded.opencodeBackupDirectory, noMarker, { recursive: true });
    fs.unlinkSync(path.join(noMarker, '.bridge-installed'));
    assert.equal(opencodeStageKind(noMarker), null);

    const missingListed = path.join(homeDir, 'oc-truncated-missing-file');
    fs.cpSync(upgraded.opencodeBackupDirectory, missingListed, { recursive: true });
    fs.unlinkSync(path.join(missingListed, 'scripts', 'mcp.mjs'));
    assert.equal(opencodeStageKind(missingListed), null);
  }

  // 2. P1-2: Locked empty obsolete subdir survives rollback & upgrade, backup empty dir stays unpruned, and locked empty root recovers.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const lockedSubdir = path.join(ocDestination, 'lib', 'obsolete-oc-locked');
    fs.mkdirSync(lockedSubdir, { recursive: true });
    fs.writeFileSync(path.join(lockedSubdir, 'old.mjs'), 'export const old = 1;\n');
    setOcVersion(ocDestination, '1.0.0');
    rewriteOcMarker(ocDestination);

    let blockSubdirRmdir = true;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs('rmdirSync', original => (target, opts) => {
      if (blockSubdirRmdir && path.resolve(String(target)) === path.resolve(lockedSubdir)) {
        throw Object.assign(new Error('locked oc subdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(lockedSubdir, 'old.mjs')), true);

    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    assert.equal(fs.existsSync(lockedSubdir), true);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
    assert.equal(opencodeStageKind(ocDestination, { allowEmptySubdirs: false }), null);

    // Backup with user-created empty subdir must not be pruned.
    const backupWithEmpty = upgraded.opencodeBackupDirectory;
    fs.mkdirSync(path.join(backupWithEmpty, 'user-empty-dir'));
    blockSubdirRmdir = false;
    unhookRmdir();
    unhookRename();

    await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(fs.existsSync(backupWithEmpty), true, 'OpenCode backup containing user empty dir must stay unpruned');
  }

  // 2b. Locked empty root ocDestination left after fresh-install rollback recovers cleanly on next install.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(configDir, PLUGIN_NAME);

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('root ocDestination rename EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs('rmdirSync', original => (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('root ocDestination rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated fresh oc rollback');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(fs.existsSync(ocDestination), true);
    assert.deepEqual(fs.readdirSync(ocDestination), []);

    const retried = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    unhookRmdir();
    unhookRename();

    assert.equal(retried.opencodeInPlaceReplaced, true);
    assert.equal(retried.opencodeBackupDirectory, null);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
    assert.equal(fs.existsSync(path.join(ocDestination, 'scripts', 'mcp.mjs')), true);
  }

  // 3. P1-3 & P2-2: Case-only rename through syncStageInPlace & restoreStageInPlace, plus locked backupDirectory in undoInPlace.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const expectedDiag = fs.readFileSync(path.join(ocDestination, 'lib', 'diagnostics.mjs'), 'utf8');

    fs.renameSync(path.join(ocDestination, 'lib', 'diagnostics.mjs'), path.join(ocDestination, 'lib', 'Diagnostics.mjs'));
    fs.renameSync(path.join(ocDestination, 'lib', 'providers', 'opencode'), path.join(ocDestination, 'lib', 'providers', 'OpenCode'));
    setOcVersion(ocDestination, '1.0.0');
    rewriteOcMarker(ocDestination);

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let backupLockHits = 0;
    const unhookUnlink = hookFs('unlinkSync', original => target => {
      if (String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        backupLockHits++;
        throw Object.assign(new Error('locked oc backup file EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    // Rollback must restore original casing AND ignore post-restore backupDirectory lock without failing rollback.
    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated oc case rollback');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookUnlink();

    assert.ok(backupLockHits >= 1, 'locked oc backupDirectory unlink must have been triggered during undoInPlace');
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib')).includes('Diagnostics.mjs'), true);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib', 'providers')).includes('OpenCode'), true);
    assert.equal(opencodeStageKind(ocDestination), 'owned');

    // Forward upgrade updates casing to lowercase cleanly.
    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    unhookRename();

    assert.equal(upgraded.opencodeInPlaceReplaced, true);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib')).includes('diagnostics.mjs'), true);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib')).includes('Diagnostics.mjs'), false);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib', 'providers')).includes('opencode'), true);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib', 'providers')).includes('OpenCode'), false);
    assert.equal(fs.readFileSync(path.join(ocDestination, 'lib', 'diagnostics.mjs'), 'utf8'), expectedDiag);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
  }
});

test('OpenCode R2 fixes: case-renamed dir remapping on case-sensitive FS, retried ocTemporary rmSync, and removeStageInPlace unlink order', async t => {
  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const full = path.join(folder, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };

  const setOcVersion = (dir, version) => {
    for (const rel of ['config/plugin-source.json', 'package.json']) {
      const file = path.join(dir, rel);
      const doc = readJson(file);
      doc.version = version;
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
  };

  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. R2 P1-1: renameCaseChangedDirs remaps destTree.files & destTree.dirs on case-sensitive filesystems.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;

    fs.renameSync(path.join(ocDestination, 'lib', 'providers', 'opencode'), path.join(ocDestination, 'lib', 'providers', 'OpenCode'));
    fs.writeFileSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'stale-oc.mjs'), 'export const stale = 1;\n');
    fs.mkdirSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'obsolete-nested'), { recursive: true });
    fs.writeFileSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'obsolete-nested', 'old.mjs'), 'export const old = 1;\n');
    fs.rmSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'binary.mjs'), { force: true });
    setOcVersion(ocDestination, '1.0.0');
    rewriteOcMarker(ocDestination);

    const resolvedRoot = path.resolve(ocDestination);
    const origReaddir = fs.readdirSync.bind(fs);
    const verifyCase = (targetPath, { throwIfNoEntry = true } = {}) => {
      const resolved = path.resolve(String(targetPath));
      const rel = path.relative(resolvedRoot, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
      let dir = resolvedRoot;
      for (const part of rel.split(path.sep)) {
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

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === resolvedRoot) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookLstat = hookFs('lstatSync', original => (targetPath, opts) => {
      if (!verifyCase(targetPath, { throwIfNoEntry: opts?.throwIfNoEntry !== false })) return undefined;
      return original(targetPath, opts);
    });
    const unhookUnlink = hookFs('unlinkSync', original => targetPath => {
      verifyCase(targetPath);
      return original(targetPath);
    });
    const unhookRmdir = hookFs('rmdirSync', original => (targetPath, opts) => {
      verifyCase(targetPath);
      return original(targetPath, opts);
    });

    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude failure for oc case remap');
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib', 'providers')).includes('OpenCode'), true);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'stale-oc.mjs')), true);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'obsolete-nested', 'old.mjs')), true);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'OpenCode', 'binary.mjs')), false);

    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    });
    unhookRmdir();
    unhookUnlink();
    unhookLstat();
    unhookRename();

    assert.equal(upgraded.opencodeInPlaceReplaced, true);
    assert.equal(fs.readdirSync(path.join(ocDestination, 'lib', 'providers')).includes('opencode'), true);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'opencode', 'stale-oc.mjs')), false);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'opencode', 'obsolete-nested')), false);
    assert.equal(fs.existsSync(path.join(ocDestination, 'lib', 'providers', 'opencode', 'binary.mjs')), true);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
  }

  // 2. R2 P1-2: transient sharing errors on ocTemporary rmSync are retried in staging finally, undoInPlace finally, and atomic rollback.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const configDir = first.opencodeConfigDir;
    setOcVersion(ocDestination, '1.0.0');
    rewriteOcMarker(ocDestination);

    let blockDirRename = true;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (blockDirRename && path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });

    // 2a. Forward live-upgrade staging finally retry.
    let forwardStageRmFailures = 0;
    const unhookRmForward = hookFs('rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && forwardStageRmFailures < 2) {
        forwardStageRmFailures++;
        throw Object.assign(new Error('transient Defender lock on ocTemporary'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
    });
    unhookRmForward();
    assert.equal(forwardStageRmFailures, 2);
    assert.equal(upgraded.opencodeInPlaceReplaced, true);
    assert.deepEqual(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);

    // 2b. undoInPlace finally retry.
    setOcVersion(ocDestination, '1.0.1');
    rewriteOcMarker(ocDestination);
    let inRollback = false;
    let undoInPlaceRmFailures = 0;
    const unhookRmUndoInPlace = hookFs('rmSync', original => (target, opts) => {
      if (inRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && undoInPlaceRmFailures < 2) {
        undoInPlaceRmFailures++;
        throw Object.assign(new Error('transient lock on undoInPlace ocTemporary'), { code: 'EPERM' });
      }
      return original(target, opts);
    });
    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') {
            inRollback = true;
            throw new Error('simulated claude failure for oc undoInPlace rmSync retry');
          }
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookRmUndoInPlace();
    assert.equal(undoInPlaceRmFailures, 2);
    assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.1');
    assert.deepEqual(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);

    // 2c. Atomic undoOcStage retry (per-file mid-deletion and root rmdirSync).
    blockDirRename = false;
    unhookRename();
    inRollback = false;
    let unlinkedEarlierInOcStage = 0;
    let sawPartialOcDelete = false;
    let atomicUndoUnlinkFailures = 0;
    let atomicUndoRmdirFailures = 0;
    const unhookUnlinkAtomic = hookFs('unlinkSync', original => target => {
      const targetStr = String(target);
      if (inRollback && targetStr.includes(`.${PLUGIN_NAME}.stage-`)) {
        if (targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && atomicUndoUnlinkFailures < 2) {
          if (unlinkedEarlierInOcStage > 0) sawPartialOcDelete = true;
          atomicUndoUnlinkFailures++;
          throw Object.assign(new Error('transient lock on atomic undo ocTemporary file'), { code: 'EACCES' });
        }
        const result = original(target);
        unlinkedEarlierInOcStage++;
        return result;
      }
      return original(target);
    });
    const unhookRmdirAtomic = hookFs('rmdirSync', original => (target, opts) => {
      if (inRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`) && atomicUndoRmdirFailures < 1) {
        atomicUndoRmdirFailures++;
        throw Object.assign(new Error('transient lock on atomic undo ocTemporary root'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    await assert.rejects(
      main(['--claude', '--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') {
            inRollback = true;
            throw new Error('simulated claude failure for oc atomic undo cleanup retry');
          }
          return '[]';
        },
        liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 500 },
      }),
      error => /claude plugin install failed/.test(error.message) && !/Rollback could not finish/.test(error.message),
    );
    unhookRmdirAtomic();
    unhookUnlinkAtomic();
    assert.equal(sawPartialOcDelete, true);
    assert.equal(atomicUndoUnlinkFailures, 2);
    assert.equal(atomicUndoRmdirFailures, 1);
    assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.1');
    assert.deepEqual(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)), []);
  }

  // 3. R2 P2-4: removeStageInPlace unlinks OpenCode manifests first (reverse order), then regular files, then .bridge-installed strictly last.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(configDir, PLUGIN_NAME);
    const unlinkedRelPaths = [];

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('root ocDestination rename EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookUnlink = hookFs('unlinkSync', original => targetPath => {
      const resolved = path.resolve(String(targetPath));
      if (resolved.startsWith(path.resolve(ocDestination) + path.sep)) {
        unlinkedRelPaths.push(path.relative(ocDestination, resolved).split(path.sep).join('/'));
      }
      return original(targetPath);
    });

    // Fail immediately after staging at the first OpenCode publication.
    // Cross-client rollback is covered separately. This isolates unlink
    // order from unrelated Claude staging and its Windows ACL processes.
    let blockedSkill = false;
    const unhookLink = hookFs('linkSync', original => (from, to) => {
      if (to === path.join(configDir, 'skills', 'bridge', 'SKILL.md')) {
        blockedSkill = true;
        throw Object.assign(new Error('skill publication blocked'), { code: 'EACCES' });
      }
      return original(from, to);
    });
    await assert.rejects(main(['--opencode'], {
      homeDir, env: {}, log() {},
      execute() { assert.fail('unexpected client invocation'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 30, fileTimeoutMs: 30 },
    }), error => blockedSkill && /EACCES/.test(error.message) && !/Rollback could not finish/.test(error.message));
    unhookLink();
    unhookUnlink();
    unhookRename();

    const expectedManifestPrefix = ['package.json', 'config/mcp-source.json', 'config/plugin-source.json'];
    assert.deepEqual(unlinkedRelPaths.slice(0, expectedManifestPrefix.length), expectedManifestPrefix);
    assert.ok(unlinkedRelPaths.length > expectedManifestPrefix.length + 1);
    assert.equal(unlinkedRelPaths.at(-1), '.bridge-installed', '.bridge-installed must be unlinked strictly last');
  }
});

test('OpenCode R4 fixes: vacant dir empty subdirs, transient publish cleanup retry without leaks, and non-silent dual .stage/.backup lock', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. P1-2: Locked vacant ocDestination with pre-existing empty colliding/obsolete subdirs installs cleanly.
  {
    const { homeDir } = installerFixture(t);
    const ocDestination = path.join(homeDir, '.config', 'opencode', PLUGIN_NAME);
    const collidingDir = path.join(ocDestination, 'package.json');
    const obsoleteDir = path.join(ocDestination, 'obsolete-oc-empty');
    fs.mkdirSync(collidingDir, { recursive: true });
    fs.mkdirSync(obsoleteDir, { recursive: true });

    let vacantPhase = true;
    const unhookRmdir = hookFs('rmdirSync', original => (target, opts) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(ocDestination)) {
        throw Object.assign(new Error('root vacant oc dir EBUSY'), { code: 'EBUSY' });
      }
      if (vacantPhase && resolved.startsWith(path.resolve(ocDestination) + path.sep)) {
        vacantPhase = false;
        throw Object.assign(new Error('transient vacant subdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    const installed = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 100 },
    });
    unhookRmdir();

    assert.equal(installed.opencodeInPlaceReplaced, true);
    assert.equal(fs.lstatSync(path.join(ocDestination, 'package.json')).isFile(), true);
    assert.equal(fs.existsSync(obsoleteDir), false);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
  }

  // 2. P2-3: Transient publish cleanup() failure retries cleanly and dual .stage-*/.backup-* lock fails loudly instead of wedging silently.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const configDir = first.opencodeConfigDir;
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), '// prior oc\n');

    let stageRmCalls = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs('rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        stageRmCalls++;
        if (stageRmCalls === 1) throw Object.assign(new Error('transient oc stage cleanup lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('must not run CLIs'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /EBUSY.*restored/i,
    );
    unhookRm();

    assert.equal(stageRmCalls, 2);
    assert.equal(fs.readFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), 'utf8'), '// prior oc\n');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
    );

    // Dual persistent lock on BOTH .stage-* and .backup-* must report rollback cleanup failure naming both directories.
    const unhookRmBoth = hookFs('rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        throw Object.assign(new Error('persistent oc stage lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookUnlinkBoth = hookFs('unlinkSync', original => target => {
      if (String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('persistent oc backup lock'), { code: 'EBUSY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--opencode'], {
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
    unhookUnlinkBoth();
    unhookRmBoth();
    unhookRename();
  }
});

test('R5 P1-1: OpenCode inPlacePublisher before-sync failure and vacant-dir TOCTOU leave zero leaks and preserve destination', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };
  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const full = path.join(folder, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };
  const setOcVersion = (dir, version) => {
    for (const rel of ['config/plugin-source.json', 'package.json']) {
      const file = path.join(dir, rel);
      const doc = readJson(file);
      doc.version = version;
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
  };

  // 1a. Transient EBUSY inside readStageTree(backupDirectory) during inPlace.publish() retries and succeeds cleanly.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    setOcVersion(ocDestination, '1.0.0');
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), '// prior oc 1.0.0\n');
    rewriteOcMarker(ocDestination);

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    let readHits = 0;
    const unhookRead = hookFs('readFileSync', original => (target, opts) => {
      const targetStr = String(target);
      if (targetStr.includes(`.${PLUGIN_NAME}.backup-`) && targetStr.endsWith(path.join('scripts', 'mcp.mjs')) && readHits < 1) {
        readHits++;
        throw Object.assign(new Error('transient oc backup read lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    const upgraded = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
    });
    unhookRead();
    unhookRename();

    assert.equal(readHits, 1);
    assert.equal(upgraded.opencodeInPlaceReplaced, true);
    assert.equal(opencodeStageKind(ocDestination), 'owned');
  }

  // 1b. Persistent readStageTree(backupDirectory) failure before syncStageInPlace starts leaves destination untouched with zero leaks.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const configDir = first.opencodeConfigDir;
    setOcVersion(ocDestination, '1.0.0');
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), '// prior oc 1.0.0\n');
    rewriteOcMarker(ocDestination);

    const mutatedTargets = [];
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)).startsWith(path.resolve(ocDestination) + path.sep)) {
        mutatedTargets.push(to);
      }
      return original(from, to);
    });
    let failBackupReadOnce = true;
    const unhookRead = hookFs('readFileSync', original => (target, opts) => {
      const targetStr = String(target);
      if (failBackupReadOnce && targetStr.includes(`.${PLUGIN_NAME}.backup-`) && targetStr.endsWith(path.join('scripts', 'mcp.mjs'))) {
        failBackupReadOnce = false;
        throw Object.assign(new Error('oc backup read EBUSY before sync'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--opencode'], {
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
    assert.deepEqual(mutatedTargets, [], 'restore() before syncStageInPlace started must not mutate ocDestination');
    assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), 'utf8'), '// prior oc 1.0.0\n');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`) || name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'zero .stage-* or .backup-* entries may leak when OpenCode publish fails before syncStageInPlace',
    );

    const recovered = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(opencodeStageKind(recovered.opencodeDestination), 'owned');
  }

  // 2. Vacant-dir TOCTOU concurrent file leaves zero .stage-* leaks, does not rmdir user's dir, and emits no "Cleanup could not finish".
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(configDir, PLUGIN_NAME);
    fs.mkdirSync(ocDestination, { recursive: true });
    const concurrentFile = path.join(ocDestination, 'concurrent.txt');

    let sawVacantRmdirBusy = false;
    let injected = false;
    let rmdirCallsAfterInject = 0;
    const unhookRmdir = hookFs('rmdirSync', original => (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(ocDestination)) {
        if (injected) rmdirCallsAfterInject++;
        sawVacantRmdirBusy = true;
        throw Object.assign(new Error('root vacant oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, opts) => {
      const result = original(target, opts);
      if (sawVacantRmdirBusy && !injected && path.resolve(String(target)) === path.resolve(ocDestination)) {
        injected = true;
        fs.writeFileSync(concurrentFile, 'created right before oc publish');
      }
      return result;
    });
    const writtenTargets = [];
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(to)).startsWith(path.resolve(ocDestination) + path.sep)) {
        writtenTargets.push(to);
      }
      return original(from, to);
    });

    await assert.rejects(
      main(['--opencode'], {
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
    assert.equal(rmdirCallsAfterInject, 0);
    assert.deepEqual(writtenTargets, []);
    assert.equal(fs.readFileSync(concurrentFile, 'utf8'), 'created right before oc publish');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'zero .stage-* entries may leak on OpenCode vacant-dir TOCTOU rejection',
    );
  }
});

test('R5 P1-2: OpenCode undoInPlace runs discardRestoredBackup when removeTemporaryStage fails and reports both basenames when both fail', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };
  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const full = path.join(folder, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };
  const setOcVersion = (dir, version) => {
    for (const rel of ['config/plugin-source.json', 'package.json']) {
      const file = path.join(dir, rel);
      const doc = readJson(file);
      doc.version = version;
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
  };

  // 1. removeTemporaryStage fails during late undoInPlace -> discardRestoredBackup still runs so future installs are NOT wedged.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const configDir = first.opencodeConfigDir;
    const skillPath = first.opencodeSkillPath;
    setOcVersion(ocDestination, '1.0.0');
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), '// prior oc 1.0.0\n');
    rewriteOcMarker(ocDestination);
    fs.writeFileSync(skillPath, '# stale skill\n');

    let inSkillRollback = false;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(skillPath)) {
        inSkillRollback = true;
        throw Object.assign(new Error('simulated oc skill publish EACCES'), { code: 'EACCES' });
      }
      return original(from, to);
    });
    let undoStageRmBlocked = 0;
    const unhookRm = hookFs('rmSync', original => (target, opts) => {
      if (inSkillRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        undoStageRmBlocked++;
        throw Object.assign(new Error('persistent oc undoInPlace .stage-* lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--opencode'], {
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

    assert.ok(undoStageRmBlocked >= 1);
    assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.0');
    assert.deepEqual(
      fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'discardRestoredBackup must still remove .backup-* when removeTemporaryStage fails during OpenCode undoInPlace',
    );
    assert.equal(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)).length, 1);

    const retried = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(opencodeStageKind(retried.opencodeDestination), 'owned');
  }

  // 2. BOTH removeTemporaryStage AND discardRestoredBackup fail during undoInPlace -> reports both basenames cleanly without homeDir leakage.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const ocDestination = first.opencodeDestination;
    const configDir = first.opencodeConfigDir;
    const skillPath = first.opencodeSkillPath;
    setOcVersion(ocDestination, '1.0.0');
    fs.writeFileSync(path.join(ocDestination, 'scripts', 'mcp.mjs'), '// prior oc 1.0.0\n');
    rewriteOcMarker(ocDestination);
    fs.writeFileSync(skillPath, '# stale skill\n');

    let inSkillRollback = false;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('persistent oc dir EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(skillPath)) {
        inSkillRollback = true;
        throw Object.assign(new Error('simulated oc skill publish EACCES'), { code: 'EACCES' });
      }
      return original(from, to);
    });
    const unhookRm = hookFs('rmSync', original => (target, opts) => {
      if (inSkillRollback && path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        throw Object.assign(new Error('persistent oc undoInPlace .stage-* lock'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });
    const unhookUnlink = hookFs('unlinkSync', original => target => {
      if (inSkillRollback && String(target).includes(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('persistent oc undoInPlace .backup-* lock'), { code: 'EBUSY' });
      }
      return original(target);
    });

    await assert.rejects(
      main(['--opencode'], {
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

    assert.equal(readJson(path.join(ocDestination, 'package.json')).version, '1.0.0');
    assert.equal(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)).length, 1);
    assert.equal(fs.readdirSync(configDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)).length, 1);
  }
});

test('R5 P2-1: OpenCode pins valid MULTI_AGENT_BRIDGE_LOG (case-normalized) and fails closed preflight on invalid values', async t => {
  for (const [input, expected] of [['debug', 'debug'], ['  Info,StdErr  ', 'info,stderr']]) {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--opencode'], {
      homeDir,
      env: { MULTI_AGENT_BRIDGE_LOG: input },
      log() {},
      execute() { assert.fail('must not run CLIs'); },
    });
    const sourceMcp = readJson(path.join(prepared.opencodeDestination, 'config', 'mcp-source.json'));
    const ocConfig = readJson(prepared.opencodeConfigPath);
    assert.equal(sourceMcp.mcpServers[PLUGIN_NAME].env.MULTI_AGENT_BRIDGE_LOG, expected);
    assert.equal(ocConfig.mcp.servers[PLUGIN_NAME].environment.MULTI_AGENT_BRIDGE_LOG, expected);
  }

  for (const invalid of ['verbose', 'info,stdout', 'debug, stderr', '   ', 'warn\n', '${MULTI_AGENT_BRIDGE_LOG}']) {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--opencode'], {
        homeDir,
        env: { MULTI_AGENT_BRIDGE_LOG: invalid },
        log() {},
        execute() { assert.fail('must not run CLIs'); },
      }),
      /MULTI_AGENT_BRIDGE_LOG/,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.config', 'opencode')), false);
  }
});

test('R5 P2-2: OpenCode backup pruning uses removeVerifiedTree and preserves concurrent edit or added file during sharing retry', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  for (const mode of ['edit-during-retry', 'added-file-enotempty']) {
    const { homeDir } = installerFixture(t);
    await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const second = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    const olderBackup = second.opencodeBackupDirectory;
    assert.ok(olderBackup && fs.existsSync(olderBackup));

    let preservedPath = null;
    const unhookUnlink = hookFs('unlinkSync', original => target => {
      const resolved = path.resolve(String(target));
      if (!preservedPath && resolved.startsWith(path.resolve(olderBackup) + path.sep)) {
        if (mode === 'edit-during-retry' && resolved === path.resolve(olderBackup, 'scripts', 'mcp.mjs')) {
          preservedPath = resolved;
          fs.writeFileSync(preservedPath, 'edited during oc backup prune retry');
          throw Object.assign(new Error('transient lock during oc backup prune'), { code: 'EBUSY' });
        }
        if (mode === 'added-file-enotempty') {
          preservedPath = path.join(olderBackup, 'user-added.txt');
          fs.writeFileSync(preservedPath, 'added during oc backup prune');
        }
      }
      return original(target);
    });

    const third = await main(['--opencode'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('must not run CLIs'); },
      liveUpgrade: { enabled: true },
    });
    unhookUnlink();

    assert.equal(third.cleanupPending, true, `${mode}: pruning conflict must set cleanupPending`);
    assert.ok(preservedPath && fs.existsSync(preservedPath), `${mode}: concurrent user change in pruned OpenCode backup must be preserved`);
    assert.equal(
      fs.readFileSync(preservedPath, 'utf8'),
      mode === 'edit-during-retry' ? 'edited during oc backup prune retry' : 'added during oc backup prune',
    );
  }
});

test('R6 P2-4: prepareOpenCodeStage validates destination before mkdir and removes newly created empty configDir when staging fails while preserving pre-existing configDir', t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. Fresh configDir (did not exist): failure during staging cleans up temporary stage AND removes newly created empty configDir.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, 'fresh-opencode-config');
    assert.equal(fs.existsSync(configDir), false);

    const unhookCopy = hookFs('copyFileSync', original => (src, dest, mode) => {
      if (path.resolve(String(dest)).startsWith(path.resolve(configDir) + path.sep)) {
        throw Object.assign(new Error('simulated staging copy ENOSPC'), { code: 'ENOSPC' });
      }
      return original(src, dest, mode);
    });

    assert.throws(
      () => prepareInstallation({
        homeDir,
        env: { OPENCODE_CONFIG_DIR: configDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
      }),
      /ENOSPC/,
    );
    unhookCopy();

    assert.equal(fs.existsSync(configDir), false, 'newly created empty configDir must be removed when OpenCode staging fails');
  }

  // 2. Pre-existing empty configDir: failure during staging cleans up temporary stage while preserving existing configDir.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, 'existing-opencode-config');
    fs.mkdirSync(configDir, { recursive: true });

    const unhookCopy = hookFs('copyFileSync', original => (src, dest, mode) => {
      if (path.resolve(String(dest)).startsWith(path.resolve(configDir) + path.sep)) {
        throw Object.assign(new Error('simulated staging copy ENOSPC'), { code: 'ENOSPC' });
      }
      return original(src, dest, mode);
    });

    assert.throws(
      () => prepareInstallation({
        homeDir,
        env: { OPENCODE_CONFIG_DIR: configDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
      }),
      /ENOSPC/,
    );
    unhookCopy();

    assert.equal(fs.existsSync(configDir), true, 'pre-existing configDir must be preserved when OpenCode staging fails');
    assert.deepEqual(fs.readdirSync(configDir), [], 'temporary stage inside pre-existing configDir must be cleaned up');
  }

  // 3. samePath(ocDestination, root) validation rejects before fs.mkdirSync(configDir, ...).
  {
    const { homeDir: srcHome } = installerFixture(t);
    const { homeDir } = installerFixture(t);
    const stagedSource = prepareInstallation({
      homeDir: srcHome,
      env: {},
      codex: true,
      claude: false,
      antigravity: false,
      opencode: false,
      log() {},
    });
    const conflictingConfigDir = path.dirname(stagedSource.destination);
    const mkdirTargets = [];
    const unhookMkdir = hookFs('mkdirSync', original => (target, opts) => {
      mkdirTargets.push(path.resolve(String(target)));
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: stagedSource.destination,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: conflictingConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
      }),
      /The OpenCode staging destination must be separate from the source repository\./,
    );
    unhookMkdir();

    assert.equal(
      mkdirTargets.includes(path.resolve(conflictingConfigDir)),
      false,
      'samePath/contained validation must reject before fs.mkdirSync(configDir, ...)',
    );
  }
});

test('R7 Item 1 & Item 6: OpenCode stage omits scripts/install.mjs and scripts/manifests.mjs, upgrades legacy 1-line v2 stages containing them, and enforces private POSIX modes', async t => {
  const { homeDir } = installerFixture(t);
  const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  const ocDestination = first.opencodeDestination;

  assert.equal(fs.existsSync(path.join(ocDestination, 'scripts', 'install.mjs')), false);
  assert.equal(fs.existsSync(path.join(ocDestination, 'scripts', 'manifests.mjs')), false);
  const markerText = fs.readFileSync(path.join(ocDestination, '.bridge-installed'), 'utf8');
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
    assertTreePrivate(ocDestination);
  }

  // Legacy 1-line v2 OpenCode stage with retired scripts/install.mjs & scripts/manifests.mjs stays recognized as owned and upgrades cleanly.
  fs.writeFileSync(path.join(ocDestination, 'scripts', 'install.mjs'), '// legacy v2 install.mjs\n');
  fs.writeFileSync(path.join(ocDestination, 'scripts', 'manifests.mjs'), '// legacy v2 manifests.mjs\n');
  fs.writeFileSync(path.join(ocDestination, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
  assert.equal(opencodeStageKind(ocDestination), 'owned');

  const upgraded = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
  assert.equal(opencodeStageKind(ocDestination), 'owned');
  assert.equal(fs.existsSync(path.join(ocDestination, 'scripts', 'install.mjs')), false);
  assert.equal(fs.existsSync(path.join(ocDestination, 'scripts', 'manifests.mjs')), false);
  assert.ok(upgraded.opencodeBackupDirectory && fs.existsSync(path.join(upgraded.opencodeBackupDirectory, 'scripts', 'install.mjs')));
});

test('R7 Item 7: concurrent first-time --opencode install that fails before entering lock never deletes ocLockDir or opencodeConfigDir', async t => {
  const { homeDir } = installerFixture(t);
  const ocConfigDir = path.join(homeDir, 'fresh-race-opencode');
  const ocLockDir = path.join(ocConfigDir, `.${PLUGIN_NAME}-install-lock`);
  const lockFile = path.join(ocLockDir, 'state.lock');
  assert.equal(fs.existsSync(ocConfigDir), false);

  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  let raceInjected = false;
  let lockReleased = false;
  let clockOffset = 0;
  const rmdirCalls = [];
  const origMkdir = fs.mkdirSync;
  const origNow = performance.now.bind(performance);

  hookFs('mkdirSync', original => (target, opts) => {
    if (!raceInjected && path.resolve(String(target)) === path.resolve(ocLockDir)) {
      raceInjected = true;
      origMkdir(ocLockDir, { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'competing-oc-installer', createdAt: Date.now() }));
      clockOffset = 30_000;
    }
    return original(target, opts);
  });
  t.mock.method(performance, 'now', () => origNow() + clockOffset);
  hookFs('rmdirSync', original => (target, opts) => {
    rmdirCalls.push(path.resolve(String(target)));
    return original(target, opts);
  });
  hookFs('readFileSync', original => (target, ...args) => {
    const res = original(target, ...args);
    if (raceInjected && !lockReleased && path.resolve(String(target)) === path.resolve(lockFile)) {
      lockReleased = true;
      try { fs.unlinkSync(lockFile); } catch {}
    }
    return res;
  });

  await assert.rejects(
    main(['--opencode'], { homeDir, env: { OPENCODE_CONFIG_DIR: ocConfigDir }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
    /Another bridge installer holds the lock/,
  );

  assert.equal(raceInjected, true);
  assert.equal(rmdirCalls.includes(path.resolve(ocLockDir)), false, 'must never rmdir ocLockDir when !enteredLock');
  assert.equal(rmdirCalls.includes(path.resolve(ocConfigDir)), false, 'must never rmdir ocConfigDir when !enteredLock');
  assert.equal(fs.existsSync(ocLockDir), true, 'competing installer lock directory must remain intact');
  assert.equal(fs.existsSync(ocConfigDir), true, 'opencodeConfigDir created by competing installer must remain intact');
});

test('R7 Item 8: OpenCode validates XDG_CONFIG_HOME and ignores whitespace-only values', async t => {
  for (const bad of ['\\\\attacker\\share\\xdg', '//attacker/share/xdg', '/tmp/${SECRET}', 'bad\nxdg', 'bad\0xdg']) {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--opencode'], { homeDir, env: { XDG_CONFIG_HOME: bad }, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /Invalid XDG_CONFIG_HOME/,
      `XDG_CONFIG_HOME must reject ${JSON.stringify(bad)}`,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.config')), false);
  }

  const { homeDir } = installerFixture(t);
  const prepared = await main(['--opencode'], {
    homeDir,
    env: { XDG_CONFIG_HOME: '   \t  ' },
    log() {},
    execute() { assert.fail('must not run CLIs'); },
  });
  assert.equal(prepared.opencodeConfigDir, path.join(homeDir, '.config', 'opencode'));
});

test('R8 C10 P1-2 & P1-3: legacy 1-line v2 OpenCode backup holding LEGACY_V2_RETIRED_FILES is preserved, and mixed-slash UNC OPENCODE_CONFIG_DIR is rejected', async t => {
  // 1. Mixed-slash UNC OPENCODE_CONFIG_DIR rejected before creating config dir.
  for (const bad of ['\\/attacker\\share\\oc', '/\\attacker/share/oc']) {
    const { homeDir } = installerFixture(t);
    await assert.rejects(
      main(['--opencode'], { homeDir, env: { OPENCODE_CONFIG_DIR: bad }, log() {}, execute() { assert.fail('no cli'); } }),
      /OPENCODE_CONFIG_DIR must be a local absolute path/,
      `OPENCODE_CONFIG_DIR must reject ${JSON.stringify(bad)}`,
    );
    assert.equal(fs.existsSync(path.join(homeDir, '.config')), false);
  }

  // 2. Legacy 1-line v2 OpenCode backup holding extra LEGACY_V2_RETIRED_FILES is NOT auto-pruned.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('no cli'); } });
    const ocConfigDir = first.opencodeConfigDir;
    const ocDestination = first.opencodeDestination;

    const legacyBackupWithRetired = path.join(ocConfigDir, `.${PLUGIN_NAME}.backup-20200101000000001-11111111-1111-4111-8111-111111111111`);
    const legacyBackupClean = path.join(ocConfigDir, `.${PLUGIN_NAME}.backup-20200101000000002-22222222-2222-4222-8222-222222222222`);
    const copyDir = (src, dst) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else fs.copyFileSync(from, to);
      }
    };
    copyDir(ocDestination, legacyBackupWithRetired);
    fs.writeFileSync(path.join(legacyBackupWithRetired, 'scripts', 'manifests.mjs'), '// edited legacy retired manifest\n');
    fs.writeFileSync(path.join(legacyBackupWithRetired, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
    assert.equal(opencodeStageKind(legacyBackupWithRetired, { allowEmptySubdirs: false }), 'owned');

    copyDir(ocDestination, legacyBackupClean);
    fs.writeFileSync(path.join(legacyBackupClean, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
    assert.equal(opencodeStageKind(legacyBackupClean, { allowEmptySubdirs: false }), 'owned');

    const second = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('no cli'); } });
    assert.ok(second.opencodeBackupDirectory && fs.existsSync(second.opencodeBackupDirectory));
    assert.equal(fs.existsSync(legacyBackupWithRetired), true, 'legacy v2 OpenCode backup with LEGACY_V2_RETIRED_FILES must NOT be auto-pruned');
    assert.equal(fs.readFileSync(path.join(legacyBackupWithRetired, 'scripts', 'manifests.mjs'), 'utf8'), '// edited legacy retired manifest\n');
    assert.equal(fs.existsSync(legacyBackupClean), false, 'clean legacy v2 OpenCode backup without extra files may still be pruned');
  }
});

test('R9 C10 P1-2 & P1-3: OpenCode undoSkill/undoConfig retry unlink/rmdir + preserve backup marker on rmdir failure, and snapshotDirectory retries cleanup rmSync', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. undoSkill and undoConfig retry transient EBUSY on unlinkSync(skillPath/configPath), marker unlink, and backupDir rmdir.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      opencode: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 500 },
    });
    const skillPath = prepared.opencodeSkillPath;
    const configPath = prepared.opencodeConfigPath;
    const configBackupDir = path.join(path.dirname(configPath), '.multi-agent-bridge-backups');
    const configMarkerPath = path.join(configBackupDir, '.bridge-installed');
    let skillUnlinkAttempts = 0;
    let configUnlinkAttempts = 0;
    let markerUnlinkAttempts = 0;
    let backupDirRmdirAttempts = 0;

    const unhookUnlink = hookFs('unlinkSync', original => target => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(skillPath)) {
        skillUnlinkAttempts++;
        if (skillUnlinkAttempts === 1) throw Object.assign(new Error('transient skill unlink EBUSY'), { code: 'EBUSY' });
      } else if (resolved === path.resolve(configPath)) {
        configUnlinkAttempts++;
        if (configUnlinkAttempts === 1) throw Object.assign(new Error('transient config unlink EBUSY'), { code: 'EBUSY' });
      } else if (resolved === path.resolve(configMarkerPath)) {
        markerUnlinkAttempts++;
        if (markerUnlinkAttempts === 1) throw Object.assign(new Error('transient config backup marker unlink EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(configBackupDir)) {
        backupDirRmdirAttempts++;
        if (backupDirRmdirAttempts === 1) throw Object.assign(new Error('transient config backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });

    prepared.undo();
    unhookUnlink();
    unhookRmdir();

    assert.equal(skillUnlinkAttempts, 2);
    assert.equal(configUnlinkAttempts, 2);
    assert.equal(markerUnlinkAttempts, 2);
    assert.equal(backupDirRmdirAttempts, 2);
    assert.equal(fs.existsSync(skillPath), false);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.existsSync(configBackupDir), false);
  }

  // 2. Persistent EBUSY on rmdirSync(configBackupDir) recreates ownership marker so subsequent --opencode install succeeds.
  {
    const { homeDir } = installerFixture(t);
    const prepared = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: {},
      codex: false,
      claude: false,
      opencode: true,
      log() {},
      liveUpgrade: { enabled: true, fileTimeoutMs: 60 },
    });
    const configBackupDir = path.join(path.dirname(prepared.opencodeConfigPath), '.multi-agent-bridge-backups');
    const configMarkerPath = path.join(configBackupDir, '.bridge-installed');
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(configBackupDir)) {
        throw Object.assign(new Error('persistent config backup rmdir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    assert.throws(() => prepared.undo(), err => err?.code === 'EBUSY');
    unhookRmdir();

    assert.equal(fs.readFileSync(configMarkerPath, 'utf8'), 'multi-agent-bridge installer v2\n');
    const reinstalled = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('no cli'); } });
    assert.equal(fs.existsSync(reinstalled.opencodeConfigPath), true);
  }

  // 3. Failed snapshotDirectory in OpenCode live in-place upgrade retries transient EBUSY on failure-path rmSync.
  {
    const { homeDir } = installerFixture(t);
    const first = await main(['--opencode'], { homeDir, env: {}, log() {}, execute() { assert.fail('no cli'); } });
    const ocConfigDir = first.opencodeConfigDir;
    const ocDestination = first.opencodeDestination;

    let rmAttempts = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('forced in-place upgrade'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs('copyFileSync', original => (src, dst, mode) => {
      if (String(dst).includes(`.${PLUGIN_NAME}.backup-`) && path.basename(String(dst)) === 'README.md') {
        throw Object.assign(new Error('simulated snapshot fatal EIO'), { code: 'EIO' });
      }
      return original(src, dst, mode);
    });
    const unhookRm = hookFs('rmSync', original => (target, opts) => {
      if (path.basename(String(target)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        rmAttempts++;
        if (rmAttempts === 1) throw Object.assign(new Error('transient snapshot cleanup rmSync EBUSY'), { code: 'EBUSY' });
      }
      return original(target, opts);
    });

    await assert.rejects(
      main(['--opencode'], {
        homeDir,
        env: {},
        log() {},
        execute() { assert.fail('no cli'); },
        liveUpgrade: { enabled: true, dirTimeoutMs: 25, fileTimeoutMs: 1000 },
      }),
      /File operation failed \(EIO\)/,
    );
    unhookRename();
    unhookCopy();
    unhookRm();

    assert.equal(rmAttempts, 2, 'snapshotDirectory failure-path rmSync must retry transient EBUSY');
    assert.deepEqual(
      fs.readdirSync(ocConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`)),
      [],
      'failed snapshot backup dir must be removed after retry',
    );
  }
});

test('R10 C10 P2-3: OpenCode link boundary and staging containment checks use realpathCanonical for Windows device prefixes and 8.3 short paths', t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. prepareOpenCodeStage uses realpathCanonical(ocDestination) when checking containment against root.
  {
    const { homeDir } = installerFixture(t);
    const configDir = path.join(homeDir, 'oc-canonical-check');
    const ocDestination = path.join(configDir, PLUGIN_NAME);
    fs.mkdirSync(ocDestination, { recursive: true });
    const origNative = fs.realpathSync.native;
    const origRealpath = fs.realpathSync;
    const destResolved = path.resolve(ocDestination);
    const canonicalRepo = origNative(repoRoot);

    fs.realpathSync.native = target => {
      if (path.resolve(String(target)) === destResolved) {
        return process.platform === 'win32' ? `\\\\?\\${path.dirname(canonicalRepo)}` : path.dirname(canonicalRepo);
      }
      return origNative(target);
    };
    fs.realpathSync = Object.assign(target => {
      if (path.resolve(String(target)) === destResolved) return path.join(path.dirname(destResolved), '7496~1', PLUGIN_NAME);
      return origRealpath(target);
    }, { native: fs.realpathSync.native });
    try {
      assert.throws(
        () => prepareInstallation({
          sourceRoot: repoRoot,
          homeDir,
          env: { OPENCODE_CONFIG_DIR: configDir },
          codex: false,
          claude: false,
          antigravity: false,
          opencode: true,
          log() {},
        }),
        /The OpenCode staging destination must be separate from the source repository\./,
      );
    } finally {
      fs.realpathSync = origRealpath;
      fs.realpathSync.native = origNative;
    }
  }

  // 2. refuseOpenCodeConfigLinks resolves os.tmpdir() via realpathCanonical(tmpDir) so a linked ancestor inside tmp is refused without walking above tmp.
  {
    const { homeDir } = installerFixture(t);
    const tmpBase = path.resolve(os.tmpdir());
    const customParent = fs.mkdtempSync(path.join(tmpBase, 'oc-r10-tmp-'));
    t.after(() => fs.rmSync(customParent, { recursive: true, force: true }));
    const configDir = path.join(customParent, 'nested', 'opencode');
    const lstatTargets = [];
    const origNative = fs.realpathSync.native;
    let sawTmpCanonical = false;

    const unhookLstat = hookFs('lstatSync', original => (target, opts) => {
      lstatTargets.push(path.resolve(String(target)));
      return original(target, opts);
    });
    fs.realpathSync.native = target => {
      if (path.resolve(String(target)) === tmpBase) {
        sawTmpCanonical = true;
        return process.platform === 'win32' ? `\\\\?\\${origNative(tmpBase)}` : origNative(tmpBase);
      }
      return origNative(target);
    };
    try {
      const prepared = prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: configDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
      });
      assert.equal(prepared.opencodeConfigDir, path.resolve(configDir));
    } finally {
      fs.realpathSync.native = origNative;
      unhookLstat();
    }
    assert.equal(sawTmpCanonical, true, 'refuseOpenCodeConfigLinks must canonicalize os.tmpdir() via realpathCanonical');
    assert.equal(lstatTargets.includes(path.resolve(configDir)), true);
  }
});

test('R11 C10 P1-1: OpenCode undoInPlace restore scratchDir and removeTemporaryStage retry ENOTEMPTY with parent/link rechecks', async t => {
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  const { homeDir } = installerFixture(t);
  const ocConfigDir = path.join(homeDir, '.config', 'opencode');
  const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
  prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: false, opencode: true, log() {} });

  // Trigger in-place upgrade, then fail opencode.json write so undoInPlace runs inPlace.restore (scratchDir cleanup) + removeTemporaryStage + discardRestoredBackup.
  const configPath = path.join(ocConfigDir, 'opencode.json');
  // Ensure opencode.json differs from the next planned output so writeTextAtomic publishes via renameSync.
  fs.writeFileSync(configPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);
  let scratchRmAttempts = 0;
  let stageRmAttempts = 0;
  let backupRootRmdirAttempts = 0;
  let backupDir = null;

  const unhookRename = hookFs('renameSync', original => (from, to) => {
    if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
      backupDir = String(to);
      throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
    }
    if (path.resolve(String(to)) === path.resolve(configPath)) {
      throw Object.assign(new Error('config publish EIO'), { code: 'EIO' });
    }
    return original(from, to);
  });
  const unhookRm = hookFs('rmSync', original => (target, options) => {
    const base = path.basename(String(target));
    if (base.startsWith('.restore-') && ++scratchRmAttempts === 1) {
      throw Object.assign(new Error('restore scratchDir ENOTEMPTY'), { code: 'ENOTEMPTY' });
    }
    if (base.startsWith(`.${PLUGIN_NAME}.stage-`) && ++stageRmAttempts === 1) {
      throw Object.assign(new Error('undo temp stage ENOTEMPTY'), { code: 'ENOTEMPTY' });
    }
    return original(target, options);
  });
  const unhookRmdir = hookFs('rmdirSync', original => target => {
    if (backupDir && path.resolve(String(target)) === path.resolve(backupDir) && ++backupRootRmdirAttempts === 1) {
      throw Object.assign(new Error('discardRestoredBackup root ENOTEMPTY'), { code: 'ENOTEMPTY' });
    }
    return original(target);
  });
  const unhookReaddir = hookFs('readdirSync', original => (target, options) => {
    if (backupDir && path.resolve(String(target)) === path.resolve(backupDir) && backupRootRmdirAttempts === 1) {
      return ['.bridge-installed', 'package.json'];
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
      antigravity: false,
      opencode: true,
      log() {},
      liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
    }),
    /EIO/,
  );
  unhookRename();
  unhookRm();
  unhookRmdir();
  unhookReaddir();

  assert.equal(scratchRmAttempts, 2, 'inPlace.restore scratchDir rmSync must retry transient ENOTEMPTY');
  assert.ok(stageRmAttempts >= 2, 'removeTemporaryStage must retry transient ENOTEMPTY');
  assert.equal(backupRootRmdirAttempts, 2, 'discardRestoredBackup removeVerifiedTree root rmdirSync must retry expected delete-pending ENOTEMPTY');
  assert.deepEqual(
    fs.readdirSync(ocConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`) || name.startsWith(`.${PLUGIN_NAME}.stage-`)),
    [],
    'rollback cleanup must leave zero stray backup or stage folders',
  );
});

test('R12 C10 P1-1 & P2-1: OpenCode removeStageInPlace ENOTEMPTY retry, undoInPlace ocTemporary mkdirSync retry/refuseLink/checkParent, and inPlace.restore scratchDir retry', async t => {
  const caseFold = process.platform === 'win32' || process.platform === 'darwin';
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. removeStageInPlace snapshots allowedChildrenByDir before unlinkStageFile and retries ENOTEMPTY on subdir and root.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const configSubdir = path.join(ocDestination, 'config');
    const configPath = path.join(ocConfigDir, 'opencode.json');
    let inRollback = false;
    let configDirAttempts = 0;
    let rootAttempts = 0;

    const unhookLink = hookFs('linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated opencode.json publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (inRollback && path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('locked oc destination forces undoInPlace remove'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      const resolved = path.resolve(String(target));
      if (inRollback && resolved === path.resolve(configSubdir) && ++configDirAttempts === 1) {
        throw Object.assign(new Error('delete-pending oc subdir ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      if (inRollback && resolved === path.resolve(ocDestination) && ++rootAttempts === 1) {
        throw Object.assign(new Error('delete-pending oc root ENOTEMPTY'), { code: 'ENOTEMPTY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, options) => {
      const resolved = path.resolve(String(target));
      if (inRollback && options === undefined && resolved === path.resolve(configSubdir) && configDirAttempts === 1) {
        return [caseFold ? 'PLUGIN-SOURCE.JSON' : 'plugin-source.json'];
      }
      if (inRollback && options === undefined && resolved === path.resolve(ocDestination) && rootAttempts === 1) {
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
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'EIO' && !/Rollback could not finish/.test(err.message),
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();
    unhookLink();

    assert.equal(configDirAttempts, 2, 'OpenCode removeStageInPlace subdir must retry ENOTEMPTY for unlinked file ghost');
    assert.equal(rootAttempts, 2, 'OpenCode removeStageInPlace root must retry ENOTEMPTY for snapshotted direct children');
    assert.equal(fs.existsSync(ocDestination), false);
  }

  // 2. undoInPlace retries transient EACCES on ocTemporary mkdirSync and EBUSY on scratchDir mkdirSync,
  //    and recovers when sourceDir was deleted before scratchDir mkdirSync retry.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const configPath = path.join(ocConfigDir, 'opencode.json');
    prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: false, opencode: true, log() {} });
    fs.writeFileSync(configPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);

    let inRollback = false;
    let ocTempMkdirAttempts = 0;
    let scratchMkdirAttempts = 0;

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated opencode.json publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs('mkdirSync', original => (target, opts) => {
      const targetStr = String(target);
      const base = path.basename(targetStr);
      if (inRollback && base.startsWith(`.${PLUGIN_NAME}.stage-`) && ++ocTempMkdirAttempts === 1) {
        throw Object.assign(new Error('NTFS delete-pending ocTemporary EACCES'), { code: 'EACCES' });
      }
      if (inRollback && base.startsWith('.restore-') && ++scratchMkdirAttempts === 1) {
        // Also simulate sourceDir (ocTemporary) disappearing before retry so inPlace.restore must recreate it safely.
        fs.rmdirSync(path.dirname(targetStr));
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
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      err => err?.code === 'EIO' && !/Rollback could not finish/.test(err.message),
    );
    unhookMkdir();
    unhookRename();

    assert.equal(ocTempMkdirAttempts, 3, 'undoInPlace retries ocTemporary mkdirSync once, and inPlace.restore recreates missing sourceDir once');
    assert.equal(scratchMkdirAttempts, 2, 'inPlace.restore must retry transient EBUSY on scratchDir mkdirSync');
    assert.equal(opencodeStageKind(ocDestination), 'owned');
    assert.deepEqual(
      fs.readdirSync(ocConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`) || name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
    );
  }

  // 3. Symlink/junction at ocTemporary during undoInPlace mkdirSync retry is refused by refuseLink.
  {
    const { homeDir } = installerFixture(t);
    const outsideDir = path.join(homeDir, 'outside-oc-temp');
    fs.mkdirSync(outsideDir, { recursive: true });
    const ocConfigDir = path.join(homeDir, '.config', 'opencode');
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const configPath = path.join(ocConfigDir, 'opencode.json');
    prepareInstallation({ sourceRoot: repoRoot, homeDir, env: {}, codex: false, claude: false, antigravity: false, opencode: true, log() {} });
    fs.writeFileSync(configPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);

    let inRollback = false;
    let ocTempMkdirAttempts = 0;

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated opencode.json publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookTempMkdir = hookFs('mkdirSync', original => (target, opts) => {
      const targetStr = String(target);
      if (inRollback && path.basename(targetStr).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        ocTempMkdirAttempts++;
        if (ocTempMkdirAttempts === 1) {
          fs.symlinkSync(outsideDir, targetStr, linkType);
          throw Object.assign(new Error('transient ocTemporary EACCES'), { code: 'EACCES' });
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
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link/.test(error.message),
    );
    unhookTempMkdir();
    unhookRename();

    assert.equal(ocTempMkdirAttempts, 1, 'refuseLink must abort before second mkdirSync on symlinked ocTemporary');
    assert.deepEqual(fs.readdirSync(outsideDir), [], 'must never create restore scratch inside symlinked ocTemporary target');
  }

  // 4. Parent configDir swapped to a symlink/junction during undoInPlace mkdirSync retry is caught by checkConfigParent.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-parent-swap');
    const outsideConfigDir = path.join(homeDir, 'outside-oc-config');
    fs.mkdirSync(outsideConfigDir, { recursive: true });
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const configPath = path.join(ocConfigDir, 'opencode.json');
    prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: { OPENCODE_CONFIG_DIR: ocConfigDir },
      codex: false,
      claude: false,
      antigravity: false,
      opencode: true,
      log() {},
    });
    fs.writeFileSync(configPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);

    let inRollback = false;
    let ocTempMkdirAttempts = 0;

    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated opencode.json publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs('mkdirSync', original => (target, opts) => {
      const targetStr = String(target);
      if (inRollback && path.basename(targetStr).startsWith(`.${PLUGIN_NAME}.stage-`)) {
        ocTempMkdirAttempts++;
        if (ocTempMkdirAttempts === 1) {
          fs.renameSync(ocConfigDir, path.join(homeDir, 'relocated-oc-parent'));
          fs.symlinkSync(outsideConfigDir, ocConfigDir, linkType);
          throw Object.assign(new Error('transient ocTemporary EACCES'), { code: 'EACCES' });
        }
      }
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 20, fileTimeoutMs: 500 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link/.test(error.message),
    );
    unhookMkdir();
    unhookRename();

    assert.equal(ocTempMkdirAttempts, 1, 'checkConfigParent must abort before second mkdirSync when configDir becomes a link');
    assert.deepEqual(fs.readdirSync(outsideConfigDir), [], 'must never create temporary stage inside symlinked configDir');
  }
});

test('R13 C10 P2-1: OpenCode renameDirectoryWithRetry, removeVacantDirectory, and vacant-dir restrictDirectory recheck checkConfigParent and target links', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };

  // 1. Swapping OPENCODE_CONFIG_DIR to a symlink/junction during ocDestination -> ocBackupDirectory rename retry aborts via checkConfigParent.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-rename-parent-swap');
    const outsideConfigDir = path.join(homeDir, 'outside-oc-rename-parent');
    fs.mkdirSync(outsideConfigDir, { recursive: true });
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: { OPENCODE_CONFIG_DIR: ocConfigDir },
      codex: false,
      claude: false,
      antigravity: false,
      opencode: true,
      log() {},
    });

    let backupRenameAttempts = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupRenameAttempts++;
        if (backupRenameAttempts === 1) {
          original(ocConfigDir, path.join(homeDir, 'relocated-oc-rename-parent'));
          fs.symlinkSync(outsideConfigDir, ocConfigDir, linkType);
          throw Object.assign(new Error('transient oc backup rename EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(from, to);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookRename();

    assert.equal(backupRenameAttempts, 1, 'checkConfigParent must abort before second renameSync when configDir becomes a link');
    assert.deepEqual(fs.readdirSync(outsideConfigDir), [], 'must not move or write inside symlinked configDir');
  }

  // 2. Replacing ocDestination with a symlink/junction during ocTemporary -> ocDestination rename retry aborts via refuseLink(destination).
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-publish-dest-swap');
    const outsideDest = path.join(homeDir, 'outside-oc-dest');
    fs.mkdirSync(outsideDest, { recursive: true });
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);

    let publishRenameAttempts = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.basename(String(from)).startsWith(`.${PLUGIN_NAME}.stage-`) && path.resolve(String(to)) === path.resolve(ocDestination)) {
        publishRenameAttempts++;
        if (publishRenameAttempts === 1) {
          fs.symlinkSync(outsideDest, ocDestination, linkType);
          throw Object.assign(new Error('transient oc publish rename EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(from, to);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 500, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookRename();

    assert.equal(publishRenameAttempts, 1, 'refuseLink(destination) must abort before second renameSync');
    assert.deepEqual(fs.readdirSync(outsideDest), [], 'must not touch symlinked ocDestination target');
  }

  // 3. removeVacantDirectory catch invokes checkConfigParent before isVacantDirectory when configDir becomes a link on EBUSY.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-vacant-parent-swap');
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const outsideConfigDir = path.join(homeDir, 'outside-oc-vacant-parent');
    const outsideVacant = path.join(outsideConfigDir, PLUGIN_NAME);
    fs.mkdirSync(ocDestination, { recursive: true });
    fs.mkdirSync(outsideVacant, { recursive: true });

    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(ocDestination) && !sawBusy) {
        sawBusy = true;
        fs.renameSync(ocConfigDir, path.join(homeDir, 'relocated-oc-vacant-parent'));
        fs.symlinkSync(outsideConfigDir, ocConfigDir, linkType);
        throw Object.assign(new Error('vacant ocDestination EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(ocDestination)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookReaddir();
    unhookRmdir();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, 'removeVacantDirectory catch must run checkConfigParent before isVacantDirectory');
    assert.deepEqual(fs.readdirSync(outsideVacant), [], 'must not publish into symlinked vacant parent');
  }

  // 4. Swapping ocDestination to a symlink/junction right after removeVacantDirectory returns is refused before restrictDirectory(ocDestination).
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-vacant-restrict-swap');
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const outsideTarget = path.join(homeDir, 'outside-oc-restrict');
    fs.mkdirSync(ocDestination, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    if (process.platform !== 'win32') fs.chmodSync(outsideTarget, 0o755);

    let sawBusy = false;
    let swapped = false;
    const origRmdir = fs.rmdirSync;
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (path.resolve(String(target)) === path.resolve(ocDestination)) {
        sawBusy = true;
        throw Object.assign(new Error('vacant ocDestination EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, opts) => {
      const result = original(target, opts);
      if (sawBusy && !swapped && path.resolve(String(target)) === path.resolve(ocDestination)) {
        swapped = true;
        origRmdir(ocDestination);
        fs.symlinkSync(outsideTarget, ocDestination, linkType);
      }
      return result;
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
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
      assert.equal(fs.lstatSync(outsideTarget).mode & 0o777, 0o755, 'restrictDirectory must not chmod through symlinked ocDestination');
    }
  }
});

test('R14 C10 P2-2 & P2-3: OpenCode snapshotDirectory, removeObsoleteDirs catch, and removeStageInPlace catch enforce symlink checks', async t => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const hookFs = (methodName, wrap) => {
    const original = fs[methodName];
    fs[methodName] = wrap(original);
    const restore = () => { fs[methodName] = original; };
    t.after(restore);
    return restore;
  };
  const rewriteOcMarker = dir => {
    const lines = [];
    const walk = (cur, prefix) => {
      for (const name of fs.readdirSync(cur).sort()) {
        const full = path.join(cur, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full, rel);
        else if (stat.isFile() && rel !== '.bridge-installed') {
          const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          lines.push(`sha256 ${digest} ${rel}`);
        }
      }
    };
    walk(dir, '');
    fs.writeFileSync(path.join(dir, '.bridge-installed'), `multi-agent-bridge installer v2\n${lines.join('\n')}\n`);
  };

  // 1. snapshotDirectory rechecks ocBackupDirectory before restrictDirectory(backupDir).
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-r14-snap-restrict');
    const outsideTarget = path.join(homeDir, 'outside-oc-snap-restrict');
    fs.mkdirSync(outsideTarget, { recursive: true });
    if (process.platform !== 'win32') fs.chmodSync(outsideTarget, 0o755);
    const first = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: { OPENCODE_CONFIG_DIR: ocConfigDir },
      codex: false,
      claude: false,
      antigravity: false,
      opencode: true,
      log() {},
    });
    const ocDestination = first.opencodeDestination;

    let swapped = false;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookMkdir = hookFs('mkdirSync', original => (target, opts) => {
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
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to replace a symbolic link\./,
    );
    unhookMkdir();
    unhookRename();

    assert.equal(swapped, true);
    assert.deepEqual(fs.readdirSync(outsideTarget), []);
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(outsideTarget).mode & 0o777, 0o755, 'restrictDirectory must not chmod through symlinked ocBackupDirectory');
    }
  }

  // 2. snapshotDirectory copySnapshotFile retry verifies backupDir ancestors before unlinkSync/copyPrivateFile.
  {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, 'oc-r14-snap-copy');
    const outsideLib = path.join(homeDir, 'outside-oc-snap-copy-lib');
    const outsideDecoy = path.join(outsideLib, 'diagnostics.mjs');
    fs.mkdirSync(outsideLib, { recursive: true });
    fs.writeFileSync(outsideDecoy, 'keep-outside-oc-diagnostics');
    const first = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: { OPENCODE_CONFIG_DIR: ocConfigDir },
      codex: false,
      claude: false,
      antigravity: false,
      opencode: true,
      log() {},
    });
    const ocDestination = first.opencodeDestination;

    let backupDir = null;
    let copyAttempts = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        backupDir = String(to);
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookCopy = hookFs('copyFileSync', original => (src, dst, mode) => {
      if (backupDir && path.resolve(String(dst)) === path.resolve(backupDir, 'lib', 'diagnostics.mjs')) {
        copyAttempts++;
        if (copyAttempts === 1) {
          const backupLib = path.join(backupDir, 'lib');
          fs.renameSync(backupLib, path.join(homeDir, 'relocated-oc-snap-copy-lib'));
          fs.symlinkSync(outsideLib, backupLib, linkType);
          throw Object.assign(new Error('transient oc snapshot copyFile EBUSY'), { code: 'EBUSY' });
        }
      }
      return original(src, dst, mode);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 500 },
      }),
      /Refusing to traverse symbolic link\./,
    );
    unhookCopy();
    unhookRename();

    assert.equal(copyAttempts, 1, 'copySnapshotFile must abort before retry 2 when backupDir/lib becomes a link');
    assert.equal(fs.readFileSync(outsideDecoy, 'utf8'), 'keep-outside-oc-diagnostics');
  }

  // 3. removeObsoleteDirs catch verifies checkConfigParent, ancestor links, and target link before directoryHasOnlyEmptySubdirs.
  for (const kind of ['parent', 'ancestor', 'target']) {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, `oc-r14-obsolete-${kind}`);
    const outsideDir = path.join(homeDir, `outside-oc-obsolete-${kind}`);
    fs.mkdirSync(path.join(outsideDir, PLUGIN_NAME, 'lib', 'obsolete-parent', 'obsolete-child'), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, 'obsolete-child'), { recursive: true });
    const first = prepareInstallation({
      sourceRoot: repoRoot,
      homeDir,
      env: { OPENCODE_CONFIG_DIR: ocConfigDir },
      codex: false,
      claude: false,
      antigravity: false,
      opencode: true,
      log() {},
    });
    const ocDestination = first.opencodeDestination;
    const obsoleteParent = path.join(ocDestination, 'lib', 'obsolete-parent');
    const obsoleteChild = path.join(obsoleteParent, 'obsolete-child');
    fs.mkdirSync(obsoleteChild, { recursive: true });
    fs.writeFileSync(path.join(obsoleteChild, 'stale.txt'), 'stale\n');
    rewriteOcMarker(ocDestination);
    assert.equal(opencodeStageKind(ocDestination), 'owned');

    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (path.resolve(String(from)) === path.resolve(ocDestination) && path.basename(String(to)).startsWith(`.${PLUGIN_NAME}.backup-`)) {
        throw Object.assign(new Error('live oc dir lock EBUSY'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (!sawBusy && path.resolve(String(target)) === path.resolve(obsoleteChild)) {
        sawBusy = true;
        if (kind === 'parent') {
          fs.renameSync(ocConfigDir, path.join(homeDir, `relocated-oc-obsolete-${kind}`));
          fs.symlinkSync(outsideDir, ocConfigDir, linkType);
        } else if (kind === 'ancestor') {
          fs.renameSync(obsoleteParent, path.join(homeDir, `relocated-oc-obsolete-${kind}`));
          fs.symlinkSync(outsideDir, obsoleteParent, linkType);
        } else {
          fs.renameSync(obsoleteChild, path.join(homeDir, `relocated-oc-obsolete-${kind}`));
          fs.symlinkSync(outsideDir, obsoleteChild, linkType);
        }
        throw Object.assign(new Error('obsolete oc dir EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(obsoleteChild)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      kind === 'ancestor' ? /Refusing to traverse symbolic link\./ : /Refusing to replace a symbolic link\./,
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, `OpenCode removeObsoleteDirs catch (${kind}) must not call directoryHasOnlyEmptySubdirs through a link`);
  }

  // 4. removeStageInPlace catch verifies checkConfigParent and refuseLink(ocDestination) on EBUSY before directoryHasOnlyEmptySubdirs.
  for (const kind of ['parent', 'destination']) {
    const { homeDir } = installerFixture(t);
    const ocConfigDir = path.join(homeDir, `oc-r14-remove-stage-${kind}`);
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const configPath = path.join(ocConfigDir, 'opencode.json');
    const outsideDir = path.join(homeDir, `outside-oc-remove-stage-${kind}`);
    fs.mkdirSync(path.join(outsideDir, PLUGIN_NAME), { recursive: true });

    let inRollback = false;
    let sawBusy = false;
    let readdirAfterBusy = 0;
    const unhookLink = hookFs('linkSync', original => (from, to) => {
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        inRollback = true;
        throw Object.assign(new Error('simulated opencode.json publish EIO'), { code: 'EIO' });
      }
      return original(from, to);
    });
    const unhookRename = hookFs('renameSync', original => (from, to) => {
      if (inRollback && path.resolve(String(from)) === path.resolve(ocDestination)) {
        throw Object.assign(new Error('locked oc destination forces undoInPlace remove'), { code: 'EBUSY' });
      }
      return original(from, to);
    });
    const unhookRmdir = hookFs('rmdirSync', original => target => {
      if (inRollback && !sawBusy && path.resolve(String(target)) === path.resolve(ocDestination)) {
        sawBusy = true;
        if (kind === 'parent') {
          fs.renameSync(ocConfigDir, path.join(homeDir, `relocated-oc-remove-stage-${kind}`));
          fs.symlinkSync(outsideDir, ocConfigDir, linkType);
        } else {
          original(ocDestination);
          fs.symlinkSync(outsideDir, ocDestination, linkType);
        }
        throw Object.assign(new Error('removeStageInPlace oc root EBUSY'), { code: 'EBUSY' });
      }
      return original(target);
    });
    const unhookReaddir = hookFs('readdirSync', original => (target, opts) => {
      if (sawBusy && path.resolve(String(target)) === path.resolve(ocDestination)) readdirAfterBusy++;
      return original(target, opts);
    });

    assert.throws(
      () => prepareInstallation({
        sourceRoot: repoRoot,
        homeDir,
        env: { OPENCODE_CONFIG_DIR: ocConfigDir },
        codex: false,
        claude: false,
        antigravity: false,
        opencode: true,
        log() {},
        liveUpgrade: { enabled: true, dirTimeoutMs: 0, fileTimeoutMs: 0 },
      }),
      error => /Rollback could not finish/.test(error.message) && /Refusing to replace a symbolic link\./.test(error.message),
    );
    unhookReaddir();
    unhookRmdir();
    unhookRename();
    unhookLink();

    assert.equal(sawBusy, true);
    assert.equal(readdirAfterBusy, 0, `OpenCode removeStageInPlace catch (${kind}) must not call directoryHasOnlyEmptySubdirs through a link`);
  }
});
