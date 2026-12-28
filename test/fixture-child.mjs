import { spawn } from 'node:child_process';
import { watch } from 'node:fs';

// On busy Windows machines a staged install can keep making progress for
// longer than the hang watchdog. Only writes in this fixture buy more time.
export function runFixtureChild(args, { cwd, env, stdinText, idleMs, outputDir }) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let timedOut = false;
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const stop = () => {
      timedOut = true;
      child.kill();
    };
    const idle = setTimeout(stop, idleMs);
    const limit = setTimeout(stop, 4 * idleMs);
    let watcher;
    if (outputDir && process.platform === 'win32') {
      try {
        watcher = watch(outputDir, { recursive: true }, () => idle.refresh());
        watcher.on('error', () => watcher.close());
      } catch { /* The original inactivity budget still applies. */ }
    }
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stdin.on('error', () => {}); // An early exit is reported by close.
    child.on('error', () => reject(new Error('Fixture process could not start')));
    child.once('close', code => {
      watcher?.close();
      clearTimeout(idle);
      clearTimeout(limit);
      if (timedOut) reject(new Error('Fixture process exceeded its activity or total time budget'));
      else resolve({ code, stdout });
    });
    child.stdin.end(stdinText);
  });
}
