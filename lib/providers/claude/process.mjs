import { hostname } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { inquire } from '../../call-time.mjs';
import { pinnedPowerShellPath, scrubChildEnv } from '../../child-env.mjs';
import { failure } from '../../outcome.mjs';

const FILETIME = /^[0-9]+$/;
const PS_LSTART = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ 0-3]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const MAX_PID = 0x7fffffff;

const transient = message => Object.assign(new Error(message), { transient: true });
const permanent = message => Object.assign(new Error(message), { permanent: true });

// Windows: one long-lived PowerShell answers creation-time queries over stdio. A shell per
// query costs hundreds of milliseconds, seconds under load; a query to the running helper costs
// about one. It reads one decimal PID per line and prints S:<FILETIME>, E:N (no such process or it
// exited), E:A (access denied for that specific PID, e.g. elevated/SYSTEM recycled PID), or E:F
// (the OS refused the query). Calling .get_StartTime() avoids PowerShell 5.1 property-getter
// swallowing of Win32Exception into $null, a single untyped catch with explicit -is checks avoids
// PS 5.1 typed-catch DLR/JIT misrouting after ~44-100 queries, and finally disposes $p. Only
// validated PIDs are written to it.
const HELPER_SCRIPT = "$ErrorActionPreference='Stop';[Console]::Out.WriteLine('R');" +
  "while($null -ne ($l=[Console]::In.ReadLine())){$n=0;if(-not [int]::TryParse($l,[ref]$n)){[Console]::Out.WriteLine('E:F');continue};" +
  "try{$p=[Diagnostics.Process]::GetProcessById($n);try{[Console]::Out.WriteLine('S:'+$p.get_StartTime().ToFileTimeUtc().ToString())}finally{$p.Dispose()}}" +
  "catch{$e=$_.Exception;while($e -is [Management.Automation.MethodInvocationException] -and $e.InnerException){$e=$e.InnerException};" +
  "if($e -is [ArgumentException] -or $e -is [InvalidOperationException]){[Console]::Out.WriteLine('E:N')}" +
  "elseif($e -is [ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5){[Console]::Out.WriteLine('E:A')}" +
  "else{[Console]::Out.WriteLine('E:F')}}}";
// Cold startup can outlive individual probes, but must not block the queue indefinitely.
const HELPER_STARTUP_MS = 20_000;
const HELPER_IDLE_MS = 60_000;
const HELPER_ABANDONED_MS = 15_000;

function abortError(signal) {
  const err = transient('The process check was interrupted.');
  if (signal?.reason !== undefined) err.cause = signal.reason;
  return err;
}

class WindowsProcessHelper {
  constructor({ spawnImpl = spawn, startupMs = HELPER_STARTUP_MS, idleMs = HELPER_IDLE_MS, abandonedMs = HELPER_ABANDONED_MS } = {}) {
    this.spawnImpl = spawnImpl;
    this.startupMs = startupMs;
    this.idleMs = idleMs;
    this.abandonedMs = abandonedMs;
    this.child = null;
    this.queue = [];
    this.active = null;
    this.idleTimer = null;
    this.pumpDeferred = false;
  }

  query(pid, signal, { killOnAbort = true } = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) {
      return Promise.reject(permanent('Process identifier must be a positive 32-bit integer.'));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const job = { pid, resolve, reject, signal, killOnAbort, onAbort: null };
      job.onAbort = () => this.abandon(job);
      signal?.addEventListener('abort', job.onAbort, { once: true });
      this.queue.push(job);
      clearTimeout(this.idleTimer);
      this.pump();
    });
  }

  settle(job, error, value) {
    if (job.settled) return;
    job.settled = true;
    job.signal?.removeEventListener('abort', job.onAbort);
    if (error) job.reject(error);
    else job.resolve(value);
  }

  abandon(job) {
    if (job.settled) return;
    const queued = this.queue.indexOf(job);
    if (queued >= 0) this.queue.splice(queued, 1);
    // Only a PID already written to the helper can leave a late answer for the next job.
    let killedActive = false;
    if (this.active === job) {
      if (job.killOnAbort === false && this.child) {
        const helper = this.child;
        const placeholder = { abandoned: true, settled: true, timer: null };
        placeholder.timer = setTimeout(() => {
          if (this.active === placeholder && this.child === helper) {
            this.lost(helper, transient('The process check helper did not respond to an abandoned query in time.'));
          }
        }, this.abandonedMs);
        placeholder.timer.unref?.();
        this.active = placeholder;
      } else {
        this.active = null;
        const helper = this.child;
        this.child = null;
        helper?.child.kill();
        killedActive = true;
      }
    }
    this.settle(job, abortError(job.signal));
    if (killedActive || !this.child) {
      if (!this.pumpDeferred) {
        this.pumpDeferred = true;
        queueMicrotask(() => { this.pumpDeferred = false; this.pump(); });
      }
    } else this.pump();
  }

  start() {
    let powerShellPath;
    try {
      powerShellPath = pinnedPowerShellPath(process.env);
    } catch {
      this.failAll(permanent('PowerShell path is unavailable.'));
      return;
    }
    let child;
    try {
      child = this.spawnImpl(powerShellPath, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', HELPER_SCRIPT],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: scrubChildEnv(process.env) });
    } catch (error) {
      this.failAll(error.code === 'ENOENT' ? permanent('PowerShell is unavailable.') : transient('PowerShell could not start.'));
      return;
    }
    const helper = { child, ready: false, buffer: '',
      pipeFailed: () => this.lost(helper, transient('The process check helper pipe failed.')) };
    this.child = helper;
    helper.startupTimer = setTimeout(() => {
      this.lost(helper, transient('The process check helper did not start in time.'));
    }, this.startupMs);
    helper.startupTimer.unref?.();
    // Only active jobs keep the bridge alive; pump() releases the child as soon as the queue drains.
    child.stdin?.unref?.();
    child.stdout?.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stdin?.on('error', helper.pipeFailed);
    child.stdout?.on('error', helper.pipeFailed);
    child.on('error', error => this.lost(helper, error.code === 'ENOENT'
      ? permanent('PowerShell is unavailable.') : transient('PowerShell could not start.')));
    child.on('exit', () => this.lost(helper, transient('The process check helper exited.')));
    child.stdout?.on('data', chunk => {
      helper.buffer += chunk;
      for (let newline; (newline = helper.buffer.indexOf('\n')) >= 0;) {
        const line = helper.buffer.slice(0, newline).trim();
        helper.buffer = helper.buffer.slice(newline + 1);
        this.answer(helper, line);
      }
    });
  }

  answer(helper, line) {
    if (this.child !== helper) return;
    if (!helper.ready) {
      if (line !== 'R') { this.lost(helper, transient('The process check helper did not start correctly.')); return; }
      clearTimeout(helper.startupTimer);
      helper.ready = true;
      this.pump();
      return;
    }
    const job = this.active;
    this.active = null;
    if (job?.timer) clearTimeout(job.timer);
    if (!job) { this.lost(helper, transient('The process check helper answered out of turn.')); return; }
    if (job.abandoned) {
      if (!(line.startsWith('S:') && FILETIME.test(line.slice(2))) && line !== 'E:N' && line !== 'E:A' && line !== 'E:F') {
        this.lost(helper, transient('The process check helper returned malformed output.'));
        return;
      }
      this.pump();
      return;
    }
    if (line.startsWith('S:') && FILETIME.test(line.slice(2))) this.settle(job, null, { start: line.slice(2) });
    else if (line === 'E:N') this.settle(job, null, { missing: true });
    else if (line === 'E:A') this.settle(job, null, { accessDenied: true });
    else if (line === 'E:F') this.settle(job, permanent('Windows refused the process check.'));
    else this.lost(helper, transient('The process check helper returned malformed output.'), job);
    this.pump();
  }

  // Every waiting query fails with the helper; the caller's retry policy paces any restart.
  lost(helper, error, job) {
    if (this.child !== helper) { if (job && !job.abandoned) this.settle(job, error); return; }
    clearTimeout(helper.startupTimer);
    this.child = null;
    helper.child.kill();
    if (job && !job.abandoned) this.settle(job, error);
    this.failAll(error);
  }

  failAll(error) {
    if (this.active?.timer) clearTimeout(this.active.timer);
    const pending = [this.active, ...this.queue.splice(0)].filter(Boolean);
    this.active = null;
    for (const job of pending) {
      if (!job.abandoned) this.settle(job, error);
    }
  }

  pump() {
    if (this.queue.length) {
      const remaining = [];
      const aborted = [];
      for (const job of this.queue) {
        if (job.signal?.aborted) aborted.push(job);
        else remaining.push(job);
      }
      if (aborted.length) {
        this.queue = remaining;
        for (const job of aborted) this.settle(job, abortError(job.signal));
      }
    }
    if (this.active) {
      if (this.active.abandoned && !this.queue.length) {
        this.child?.child.unref?.();
        this.active.timer?.unref?.();
      } else {
        this.child?.child.ref?.();
        this.active.timer?.ref?.();
      }
      return;
    }
    if (!this.queue.length) {
      clearTimeout(this.idleTimer);
      if (this.child) {
        this.child.child.unref?.();
        if (!this.child.ready) return;
        this.idleTimer = setTimeout(() => this.stop(), this.idleMs);
        this.idleTimer.unref?.();
      }
      return;
    }
    if (!this.child) { this.start(); if (!this.child) return; }
    this.child.child.ref?.();
    if (!this.child.ready) return;
    const job = this.queue.shift();
    this.active = job;
    const helper = this.child;
    try { helper.child.stdin.write(`${job.pid}\n`); }
    catch { helper.pipeFailed(); }
  }

  stop() {
    clearTimeout(this.idleTimer);
    const helper = this.child;
    this.child = null;
    if (helper) {
      clearTimeout(helper.startupTimer);
      helper.child.stdin?.end();
      helper.child.kill();
    }
    this.failAll(transient('The process check was stopped.'));
  }
}

let windowsHelper = null;

/** Stop the Windows helper, for example when the MCP server shuts down. */
export function stopProcessProbe() {
  windowsHelper?.stop();
  windowsHelper = null;
}

function macProcessStart(pid, signal) {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf8', maxBuffer: 16_384, signal, env: { ...scrubChildEnv(process.env), LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout, stderr) => {
        if (!error) { resolve({ start: String(stdout).trim() }); return; }
        if (error.code === 'ENOENT') reject(permanent('/bin/ps is unavailable.'));
        // ps exits with 1 and prints nothing when no process has the PID.
        else if (error.code === 1 && !error.killed && !error.signal && !String(stdout).trim() && !String(stderr ?? '').trim()) {
          resolve({ missing: true });
        }
        else reject(transient('ps did not answer.'));
      });
  });
}

/** Ask the OS for a process's creation token: { start }, { missing: true } or { accessDenied: true }.
 * Throws an error marked `transient` when another attempt may succeed, and `permanent` when the check cannot run here. */
export function readProcessStart(pid, { platform = process.platform, signal, killOnAbort = true } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) {
    return Promise.reject(permanent('Process identifier must be a positive 32-bit integer.'));
  }
  if (platform === 'win32') {
    windowsHelper ??= new WindowsProcessHelper();
    return windowsHelper.query(pid, signal, { killOnAbort });
  }
  return macProcessStart(pid, signal);
}

/** For tests of the helper protocol only. */
export const testing = { WindowsProcessHelper };

/**
 * Verify the registry's creation token against the actual local process. A confirmed change, exit
 * or per-PID access denial fails at once; a check that cannot finish is retried within the call
 * deadline and then reported as unverified, never as a change. The injectable probe and platform
 * keep policy tests independent of the host. `kind` on the thrown error: invalid, changed, exited,
 * access_denied, unverified or unavailable.
 */
export async function verifyClaudeProcess(record, { platform = process.platform, hostName = hostname(),
  probe = readProcessStart, signal } = {}) {
  if (!['win32', 'darwin'].includes(platform)) {
    throw failure('The bridge cannot verify a Claude Code conversation on this operating system. Use Windows or macOS.',
      'identity_check_unavailable', { kind: 'unavailable' });
  }
  const expectedDomain = platform === 'win32' ? `win32:${hostName.toLowerCase()}` : 'darwin';
  const format = platform === 'win32' ? FILETIME : PS_LSTART;
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || record.pid > MAX_PID || record.pidDomain !== expectedDomain ||
      typeof record.procStart !== 'string' || !record.procStart ||
      !format.test(record.procStart)) {
    throw Object.assign(new Error('The Claude Code registration is for another computer or has invalid creation metadata.'),
      { kind: 'invalid' });
  }
  let result;
  try {
    result = await inquire(async ({ signal: attempt }) => {
      const answer = await probe(record.pid, { platform, signal: attempt });
      if (answer?.missing === true || answer?.accessDenied === true) return answer;
      const start = typeof answer?.start === 'string' ? answer.start.trim() : '';
      if (!format.test(start)) throw transient('The process check returned malformed output.');
      return { start };
    }, { signal });
  } catch (error) {
    if (error.code === 'ABORT_ERR' || error.code === 'BRIDGE_OUTPUT_BUSY') throw error;
    if (error.kind === 'access_denied' || error.code === 'PROCESS_ACCESS_DENIED') {
      throw Object.assign(new Error('Access to inspect this Claude Code process was denied.'), { kind: 'access_denied' });
    }
    if (error.code === 'BRIDGE_DEADLINE' || error.transient || error.inconclusive) {
      throw Object.assign(new Error('Could not verify the Claude Code process in time.'), { kind: 'unverified' });
    }
    throw Object.assign(new Error('The Claude Code process check cannot run on this computer.'), { kind: 'unavailable' });
  }
  if (result.missing) throw Object.assign(new Error('The Claude Code process has exited.'), { kind: 'exited' });
  if (result.accessDenied) {
    throw Object.assign(new Error('Access to inspect this Claude Code process was denied.'), { kind: 'access_denied' });
  }
  if (result.start !== record.procStart) {
    throw Object.assign(new Error('The running process does not match the Claude Code registration.'), { kind: 'changed' });
  }
}
