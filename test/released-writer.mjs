// Windows release-only gate. A skipped, renamed or missing real-writer test is not a pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = process.argv[2];
if (process.platform !== 'win32' || !dir) throw new Error('Run on Windows with the path to a disposable v1.0.6 git archive export.');
const root = fs.realpathSync(dir);
assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, '1.0.6');
const files = ['./manual.test.mjs', './runtime-contract.test.mjs'].map(name => fileURLToPath(new URL(name, import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-released-writer-'));
let result;
try {
  const env = { BRIDGE_TEST_106_ROOT: root, MULTI_AGENT_BRIDGE_DAEMON: 'off' };
  for (const key of ['SystemRoot','WINDIR','COMSPEC','PATH','PATHEXT','COMPUTERNAME']) if (process.env[key]) env[key] = process.env[key];
  for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','CLAUDE_CONFIG_DIR','CODEX_HOME','XDG_DATA_HOME']) {
    env[key] = ['HOME','USERPROFILE'].includes(key) ? home : path.join(home, key.toLowerCase()); fs.mkdirSync(env[key], { recursive: true });
  }
  result = spawnSync(process.execPath, [
    '--test',
    '--test-reporter=tap',
    '--test-name-pattern=^(?:real v1\\.0\\.6 sees|ST01: a real 1\\.0\\.6 contender)',
    ...files,
  ], { env, cwd: home, windowsHide: true, encoding: 'utf8' });
} finally {
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
}
if (result.error) throw result.error;
process.stdout.write(result.stdout); process.stderr.write(result.stderr);
assert.equal(result.status, 0);
const selected = result.stdout.split(/\r?\n/).filter(line => /^ok \d+ - (?:real v1\.0\.6 sees|ST01: a real 1\.0\.6 contender)/.test(line));
assert.equal(selected.length, 2, 'the release must exercise both live 1.0.6 writer tests');
assert.ok(selected.some(line => /^ok \d+ - real v1\.0\.6 sees/.test(line)), 'missing real v1.0.6 manual test');
assert.ok(selected.some(line => /^ok \d+ - ST01: a real 1\.0\.6 contender/.test(line)), 'missing ST01 runtime-contract test');
for (const line of selected) assert.doesNotMatch(line, /#\s*(?:SKIP|TODO)/i);
assert.match(result.stdout, /^# pass 2$/m);
