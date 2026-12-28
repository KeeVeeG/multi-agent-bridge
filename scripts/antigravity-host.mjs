#!/usr/bin/env node
// Standalone Antigravity bridge host daemon/sidecar.
// Reads ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN from the environment (never
// persisting them to disk), deduplicates against an already-live host for the same LS,
// publishes an ephemeral TLS 1.2 PSK endpoint into stateDir, monitors LS liveness,
// and cleans up its registration on SIGINT, SIGTERM, LS exit, or stdin EOF (--exit-on-stdin-close).
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { diagEvent } from '../lib/diagnostics.mjs';
import { isMainModule, releaseOwnCwd } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import { findLiveAntigravityHostForLs, readAntigravityHostPins, startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { stopProcessProbe } from '../lib/providers/claude/process.mjs';

const runtimeVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const baseVersion = value => (typeof value === 'string' && value ? value.split('+')[0] : null);
const runtimeBaseVersion = baseVersion(runtimeVersion);
const PINNED_SIDECAR_KEYS = [
  'MULTI_AGENT_BRIDGE_STATE_DIR',
  'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
  'MULTI_AGENT_BRIDGE_LOG',
];
const DEFAULT_LIVENESS_INTERVAL_MS = 30_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 12_000;
const DEFAULT_LIVENESS_FAILURE_LIMIT = 3;
const STARTUP_STATE_BUSY_RETRIES = 5;

function createStderrWriter(stderr) {
  let pendingWrites = 0;
  let finished = false;
  let detachTimer = null;
  const ignoreStderrError = () => {};
  const detachIfDone = () => {
    if (!finished || pendingWrites !== 0 || detachTimer) return;
    // Node's Writable onwriteError invokes write callbacks before emitting 'error'
    // on process.nextTick; defer detachment to setImmediate so async EPIPE never escapes.
    detachTimer = setImmediate(() => {
      detachTimer = null;
      if (finished && pendingWrites === 0) stderr?.off?.('error', ignoreStderrError);
    });
    detachTimer.unref?.();
  };
  stderr?.on?.('error', ignoreStderrError);
  return {
    write(text) {
      if (!stderr || stderr.destroyed || stderr.writableEnded) return;
      if (detachTimer) { clearImmediate(detachTimer); detachTimer = null; }
      pendingWrites++;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        pendingWrites--;
        detachIfDone();
      };
      try {
        stderr.write(text, done);
      } catch {
        done();
      }
    },
    dispose() {
      finished = true;
      detachIfDone();
    },
  };
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

export async function runAntigravityHostSidecar({
  env = process.env,
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stderr = process.stderr,
  configUrl,
  platform = process.platform,
  livenessIntervalMs = DEFAULT_LIVENESS_INTERVAL_MS,
  livenessTimeoutMs = DEFAULT_LIVENESS_TIMEOUT_MS,
  livenessFailureLimit = DEFAULT_LIVENESS_FAILURE_LIMIT,
} = {}) {
  const logError = createStderrWriter(stderr);
  const exitOnStdinClose = argv.includes('--exit-on-stdin-close');
  const ignoreStdinError = () => {};
  let stdinErrorGuardAttached = false;
  const attachStdinErrorGuard = () => {
    if (!exitOnStdinClose || stdinErrorGuardAttached || !stdin) return;
    stdinErrorGuardAttached = true;
    stdin.on?.('error', ignoreStdinError);
  };
  try {
    if (hasUnsafeNodeDebug(env, { platform })) {
      logError.write(`Antigravity bridge host did not start: ${UNSAFE_NODE_DEBUG_ADVICE}\n`);
      return 1;
    }
    const lsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
    const csrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform);
    if (!lsAddress || !csrfToken) {
      logError.write('Antigravity bridge host requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in the environment.\n');
      return 1;
    }

    const effectiveEnv = { ...env };
    let pinned;
    try {
      pinned = readAntigravityHostPins(configUrl);
    } catch {
      logError.write('Antigravity bridge host could not read a valid staged MCP configuration.\n');
      return 1;
    }
    for (const key of PINNED_SIDECAR_KEYS) {
      const existingValue = readEnvLast(effectiveEnv, key, platform);
      if (platform === 'win32') {
        const upper = key.toUpperCase();
        for (const envKey of Object.keys(effectiveEnv)) {
          if (envKey.toUpperCase() === upper) delete effectiveEnv[envKey];
        }
      }
      const resolved = existingValue || pinned[key];
      if (resolved) effectiveEnv[key] = resolved;
    }

    let stateDir;
    let host;
    const startupController = new AbortController();
    let startupStopDetail = null;
    const abortStartup = detail => {
      if (startupController.signal.aborted) return;
      startupStopDetail = detail;
      startupController.abort(new Error(`Antigravity bridge host startup cancelled (${detail}).`));
    };
    const onStartupSigint = () => abortStartup('sigint');
    const onStartupSigterm = () => abortStartup('sigterm');
    const onStartupStdinClose = () => abortStartup('stdin_eof');
    let startupListenersAttached = false;
    const detachStartupListeners = () => {
      if (!startupListenersAttached) return;
      startupListenersAttached = false;
      process.off('SIGINT', onStartupSigint);
      process.off('SIGTERM', onStartupSigterm);
      if (exitOnStdinClose) {
        stdin.off('end', onStartupStdinClose);
        stdin.off('close', onStartupStdinClose);
        stdin.off('error', onStartupStdinClose);
      }
    };

    const reportExistingHost = existing => {
      const existingBase = baseVersion(existing.version);
      const versionMismatch = existingBase !== runtimeBaseVersion;
      diagEvent({
        comp: 'ag_host',
        op: 'host_start',
        app: 'antigravity',
        ok: true,
        detail: 'dedup_existing',
        host_pid: existing.pid,
        ...(versionMismatch ? { reason: 'version_mismatch', lvl: 'warn' } : {}),
      }, { stateDir, env: effectiveEnv, stderr });
      const versionNote = versionMismatch
        ? ` Warning: the running host is ${existingBase ?? `older than ${runtimeBaseVersion}`}, while this script is ${runtimeBaseVersion}; stop pid ${existing.pid} and restart to upgrade.`
        : '';
      logError.write(`Antigravity bridge host is already running for this Language Server (pid ${existing.pid}, port ${existing.port}).${versionNote}\n`);
      return 0;
    };

    const emitStartupCancelledStop = () => {
      diagEvent({
        comp: 'ag_host',
        op: 'host_stop',
        app: 'antigravity',
        ok: true,
        detail: startupStopDetail ?? 'sigterm',
      }, { stateDir, env: effectiveEnv, stderr });
    };

    process.on('SIGINT', onStartupSigint);
    process.on('SIGTERM', onStartupSigterm);
    startupListenersAttached = true;
    if (exitOnStdinClose) {
      attachStdinErrorGuard();
      if (stdin.destroyed || stdin.readableEnded) {
        abortStartup('stdin_eof');
      } else {
        stdin.on('end', onStartupStdinClose);
        stdin.on('close', onStartupStdinClose);
        stdin.on('error', onStartupStdinClose);
        stdin.resume();
      }
    }

    try {
      stateDir = defaultStateDir({ env: effectiveEnv, platform });
      if (startupController.signal.aborted) {
        detachStartupListeners();
        emitStartupCancelledStop();
        return 0;
      }
      let allowDedup = true;
      let busyAttempts = 0;
      const waitBusyBackoff = async () => {
        const baseMs = 250 + busyAttempts * 150;
        busyAttempts++;
        const jitteredMs = Math.max(250, Math.min(1000, Math.round(baseMs * (0.8 + Math.random() * 0.4))));
        await delay(jitteredMs, undefined, { signal: startupController.signal });
      };
      const findLiveHostForStartup = async () => {
        for (;;) {
          if (startupController.signal.aborted) return { aborted: true, existing: null };
          try {
            return {
              aborted: false,
              existing: await findLiveAntigravityHostForLs({
                stateDir,
                lsAddress,
                csrfToken,
                signal: startupController.signal,
              }),
            };
          } catch (findError) {
            if (startupController.signal.aborted) throw findError;
            if (findError?.code === 'HOST_JSON_CORRUPT') {
              return { aborted: false, existing: null };
            }
            if (findError?.reason !== 'state_busy' || busyAttempts >= STARTUP_STATE_BUSY_RETRIES) {
              throw findError;
            }
            await waitBusyBackoff();
          }
        }
      };

      const initialCheck = await findLiveHostForStartup();
      if (initialCheck.aborted) {
        detachStartupListeners();
        emitStartupCancelledStop();
        return 0;
      }
      if (initialCheck.existing) {
        detachStartupListeners();
        return reportExistingHost(initialCheck.existing);
      }

      for (;;) {
        if (startupController.signal.aborted) {
          detachStartupListeners();
          emitStartupCancelledStop();
          return 0;
        }
        try {
          host = await startAntigravityHostServer({
            stateDir,
            lsAddress,
            csrfToken,
            env: effectiveEnv,
            signal: startupController.signal,
            unref: false,
            backgroundIndex: true,
            dedupLsKey: allowDedup,
            platform,
          });
          break;
        } catch (startError) {
          if (startupController.signal.aborted) throw startError;
          if (startError?.duplicateLsKey === true && allowDedup) {
            const afterRace = await findLiveHostForStartup();
            if (afterRace.aborted) {
              detachStartupListeners();
              emitStartupCancelledStop();
              return 0;
            }
            if (afterRace.existing) {
              detachStartupListeners();
              return reportExistingHost(afterRace.existing);
            }
            // Existing same-lsKey record is stale/unhealthy; retry publication once without dedup.
            allowDedup = false;
            continue;
          }
          if (startError?.reason !== 'state_busy' || busyAttempts >= STARTUP_STATE_BUSY_RETRIES) {
            throw startError;
          }
          await waitBusyBackoff();
          const afterRetry = await findLiveHostForStartup();
          if (afterRetry.aborted) {
            detachStartupListeners();
            emitStartupCancelledStop();
            return 0;
          }
          if (afterRetry.existing) {
            detachStartupListeners();
            return reportExistingHost(afterRetry.existing);
          }
        }
      }
      if (startupController.signal.aborted) {
        detachStartupListeners();
        await Promise.resolve(host.close()).catch(() => {});
        emitStartupCancelledStop();
        return 0;
      }
      diagEvent({
        comp: 'ag_host',
        op: 'host_start',
        app: 'antigravity',
        ok: true,
        detail: 'started',
        host_pid: process.pid,
      }, { stateDir, env: effectiveEnv, stderr });
      if (typeof host.warmList === 'function') {
        void Promise.resolve(host.warmList()).catch(() => {});
      }
    } catch (error) {
      detachStartupListeners();
      if (startupController.signal.aborted) {
        if (host) await Promise.resolve(host.close()).catch(() => {});
        emitStartupCancelledStop();
        return 0;
      }
      const reason = reasonOf(error);
      diagEvent({
        comp: 'ag_host',
        op: 'host_start',
        app: 'antigravity',
        ok: false,
        reason,
        detail: 'start_failed',
      }, { stateDir, env: effectiveEnv, stderr });
      const advice = reason === 'invalid_argument'
        ? 'Check ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.'
        : 'Check access to the shared bridge state directory and retry.';
      logError.write(`Antigravity bridge host failed to start (${reason}). ${advice}\n`);
      return 1;
    }

    await new Promise(resolve => {
      let stopping = false;
      let probing = false;
      let consecutiveFailures = 0;
      let consecutiveTimeouts = 0;
      let probeController = null;
      let livenessTimer = null;

      const onSigint = () => shutdown('sigint');
      const onSigterm = () => shutdown('sigterm');
      const onStdinClose = () => shutdown('stdin_eof');

      const shutdown = (stopDetail = 'sigterm') => {
        if (stopping) return;
        stopping = true;
        if (livenessTimer) {
          clearInterval(livenessTimer);
          livenessTimer = null;
        }
        if (probeController) {
          try { probeController.abort(); } catch { /* ignore */ }
          probeController = null;
        }
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        if (exitOnStdinClose) {
          stdin.off('end', onStdinClose);
          stdin.off('close', onStdinClose);
          stdin.off('error', onStdinClose);
          stdin?.pause?.();
          stdin?.unref?.();
        }
        diagEvent({
          comp: 'ag_host',
          op: 'host_stop',
          app: 'antigravity',
          ok: true,
          detail: stopDetail,
        }, { stateDir, env: effectiveEnv, stderr });
        Promise.resolve(host.close({ reason: stopDetail })).catch(() => {}).then(resolve);
      };

      if (Number.isFinite(livenessIntervalMs) && livenessIntervalMs > 0) {
        livenessTimer = setInterval(async () => {
          if (stopping || probing) return;
          if (typeof host.isBusy === 'function' && host.isBusy()) return;
          probing = true;
          probeController = new AbortController();
          try {
            await host.checkLsHealth(probeController.signal, livenessTimeoutMs);
            consecutiveFailures = 0;
            consecutiveTimeouts = 0;
          } catch (error) {
            if (stopping) return;
            const reason = reasonOf(error);
            if (
              error?.reason === 'route_unavailable' ||
              error?.reason === 'access_denied' ||
              error?.reason === 'protocol_incompatible'
            ) {
              consecutiveFailures++;
              consecutiveTimeouts = 0;
              diagEvent({
                comp: 'ag_host',
                op: 'host_liveness',
                app: 'antigravity',
                ok: false,
                lvl: consecutiveFailures >= livenessFailureLimit ? 'error' : 'warn',
                reason,
                counts: { consecutive_failures: consecutiveFailures },
              }, { stateDir, env: effectiveEnv, stderr });
              if (consecutiveFailures >= livenessFailureLimit) {
                logError.write('Antigravity Language Server is no longer reachable; shutting down bridge host.\n');
                shutdown('ls_unreachable');
              }
            } else {
              consecutiveTimeouts++;
              diagEvent({
                comp: 'ag_host',
                op: 'host_liveness',
                app: 'antigravity',
                ok: false,
                lvl: consecutiveTimeouts >= 3 ? 'warn' : 'debug',
                reason,
                counts: {
                  consecutive_failures: consecutiveFailures,
                  consecutive_timeouts: consecutiveTimeouts,
                },
              }, { stateDir, env: effectiveEnv, stderr });
            }
          } finally {
            probing = false;
            probeController = null;
          }
        }, livenessIntervalMs);
        livenessTimer.unref?.();
      }

      // Synchronously hand off from startup abort listeners to steady-state shutdown listeners.
      detachStartupListeners();
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      if (exitOnStdinClose) {
        if (stdin.destroyed || stdin.readableEnded) {
          shutdown('stdin_eof');
          return;
        }
        stdin.on('end', onStdinClose);
        stdin.on('close', onStdinClose);
        stdin.on('error', onStdinClose);
        stdin.resume();
      }
    });
    return 0;
  } finally {
    if (exitOnStdinClose) {
      stdin?.pause?.();
      stdin?.unref?.();
      if (stdinErrorGuardAttached) {
        stdinErrorGuardAttached = false;
        const detachStdinGuard = setImmediate(() => {
          stdin?.off?.('error', ignoreStdinError);
        });
        detachStdinGuard.unref?.();
      }
    }
    logError.dispose();
  }
}

if (isMainModule(import.meta.url)) {
  releaseOwnCwd(import.meta.url);
  process.stderr.on('error', () => {});
  process.stdin?.on?.('error', () => {});
  try {
    process.exitCode = await runAntigravityHostSidecar();
  } finally {
    stopProcessProbe();
  }
}
