import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveOpenCodeConfigDir } from '../lib/providers/opencode/binary.mjs';
import { resolveOpenCodeStateDir } from '../lib/providers/opencode/service.mjs';
import { cleanBaseEnv } from './fixture-env.mjs';

test('fixture environment isolates registration and client discovery even with mixed-case host keys', () => {
  const root = path.resolve('fixture-home');
  const ambient = { SystemRoot: 'system', Temp: 'temp', Path: 'path', ComSpec: 'shell' };
  for (const name of ['Home', 'userProfile', 'APPDATA', 'localAppData', 'Xdg_State_Home', 'xdg_config_home',
    'OpenCode_Config_Dir', 'OpenCode_server_password', 'multi_AGENT_bridge_OPENCODE_url',
    'Multi_agent_bridge_opencode_service_file', 'codex_HOME', 'claude_config_dir', 'CODEX_thread_ID',
    'Claude_code_messaging_socket', 'Antigravity_ls_address', 'https_PROXY', 'node_debug']) {
    ambient[name] = 'inherited';
  }
  const env = cleanBaseEnv(root, { CODEX_THREAD_ID: 'fixture' }, ambient);
  assert.ok(!Object.values(env).includes('inherited'));
  assert.equal(env.HOME, root);
  assert.equal(env.USERPROFILE, root);
  assert.equal(resolveOpenCodeConfigDir(env), path.join(root, 'xdg-config', 'opencode'));
  assert.equal(resolveOpenCodeStateDir(env), path.join(root, 'xdg-state-empty', 'opencode'));
  assert.equal(env.CODEX_THREAD_ID, 'fixture');
  for (const key of ['SystemRoot', 'Temp', 'Path', 'ComSpec']) assert.equal(env[key], ambient[key]);
});

test('test launcher refuses unsafe debug tracing before spawning the suite', () => {
  // Set the flag after Node initializes tracing and stub the runner even if the guard regresses.
  const probe = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    child.spawnSync = () => ({ status: 91 });
    syncBuiltinESMExports();
    process.env.NODE_DEBUG = 'child_process';
    await import('./scripts/test.mjs');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('disable NODE_DEBUG'));
});
