import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { cleanBaseEnv } from '../test/fixture-env.mjs';

// Explicit discovery keeps scratch copies and release builds outside the suite.
// Pass concrete paths so Node 20 on Windows does not need shell glob expansion.
const root = fileURLToPath(new URL('../', import.meta.url));
const tests = fs.readdirSync(path.join(root, 'test'))
  .filter(name => name.endsWith('.test.mjs')).sort().map(name => path.join(root, 'test', name));
if (!tests.length) throw new Error('No tests found in test/.');
// The lock-recovery stress tests already run several child processes. Running
// every file concurrently can exhaust their bounded lock-acquisition deadline.
// The parent can log the entire child environment before the runner even starts.
if (hasUnsafeNodeDebug()) {
  process.stderr.write(`Before running tests, ${UNSAFE_NODE_DEBUG_ADVICE}\n`);
  process.exitCode = 1;
} else {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-agent-bridge-tests-'));
  try {
    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...tests],
      { cwd: root, stdio: 'inherit', windowsHide: true, env: cleanBaseEnv(home) });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(`Warning: could not remove temporary test home ${home}: ${error.code || error.message}\n`);
    }
  }
}
