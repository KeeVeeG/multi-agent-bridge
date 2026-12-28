#!/usr/bin/env node
// Antigravity hook script (SessionStart, PreInvocation, PreToolUse) that records
// the active conversation identity into the lock-free shared bridge caller store.
// Fails open silently: PreToolUse emits empty stdout "" (so Antigravity never interprets
// `{}` as an empty decision and denies the tool call), while SessionStart/PreInvocation emit `{}\n`.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isLocalAbsolutePath, scrubChildEnv } from '../lib/child-env.mjs';
import { diagEvent } from '../lib/diagnostics.mjs';
import { isMainModule, releaseOwnCwd } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug } from '../lib/node-debug.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { waitForSharingRetry } from '../lib/state-files.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import {
  assertNotAntigravitySubagent,
  BRIDGE_SERVER_NAMES,
  callersDirPaths,
  hasAntigravitySubagentMetadata,
  hashAntigravityArgs,
  normalizeBridgeToolName,
  recordAntigravityCaller,
  recordDeniedAntigravityCall,
} from '../lib/providers/antigravity/caller.mjs';
import { validateCsrfToken, validateLoopbackAddress } from '../lib/providers/antigravity/client.mjs';
import {
  claimAntigravityHostLsExitedOnce,
  clearAntigravityHostLsExited,
  computeLsKey,
  inspectAntigravityHostRegistrySync,
  readAntigravityHostPins,
} from '../lib/providers/antigravity/host.mjs';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const HOST_SCRIPT_URL = new URL('../scripts/antigravity-host.mjs', import.meta.url);
const ALLOWED_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PreToolUse']);
const DEAD_HOST_MARKER_RE = /^dead-host-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.notified$/;
const AUTOSTART_MARKER_RE = /^autostart-[0-9a-f]{16}\.lock$/;
const AUTOSTART_COOLDOWN_MS = 30_000;
const AUTOSTART_FUTURE_SKEW_MS = 60_000;
const AUTOSTART_GUARD_STALE_MS = 5_000;
const DEAD_HOST_NOTICE = 'Multi-Agent Bridge notice: the previously running Antigravity bridge host exited (for example after a Language Server restart), so peer apps cannot reach this session. If peer communication is needed, restart it in the background with: node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs';

function resolveHookStateDir(env, getPinned, platform = process.platform) {
  const stateDir = readEnvLast(env, 'MULTI_AGENT_BRIDGE_STATE_DIR', platform) || getPinned().MULTI_AGENT_BRIDGE_STATE_DIR;
  const effectiveEnv = { ...env };
  if (platform === 'win32') {
    for (const envKey of Object.keys(effectiveEnv)) {
      if (envKey.toUpperCase() === 'MULTI_AGENT_BRIDGE_STATE_DIR') delete effectiveEnv[envKey];
    }
  } else {
    delete effectiveEnv.MULTI_AGENT_BRIDGE_STATE_DIR;
  }
  if (stateDir) effectiveEnv.MULTI_AGENT_BRIDGE_STATE_DIR = stateDir;
  return defaultStateDir({ env: effectiveEnv, platform });
}

function readBoundedStream(stream, maxBytes) {
  if (!stream) return Promise.resolve('');
  if (stream.errored) return Promise.reject(stream.errored);
  if (stream.destroyed || stream.readableEnded) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      stream.off?.('data', onData);
      stream.off?.('end', onEnd);
      stream.off?.('close', onClose);
      const detachError = setImmediate(() => {
        stream.off?.('error', onError);
      });
      detachError.unref?.();
      if (error) reject(error);
      else resolve(value);
    };
    const decodeAndFinish = () => {
      if (done) return;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        finish(null, text);
      } catch (error) {
        finish(error);
      }
    };
    const onData = chunk => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('Hook stdin payload exceeded size limit.'));
        stream.destroy?.();
        return;
      }
      chunks.push(buf);
    };
    const onError = error => finish(error);
    const onEnd = () => decodeAndFinish();
    const onClose = () => {
      if (done) return;
      if (stream.errored) return finish(stream.errored);
      decodeAndFinish();
    };
    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('end', onEnd);
    stream.once('close', onClose);
  });
}

function parseArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  if (typeof rawArgs === 'string') {
    if (!rawArgs.trim()) return undefined;
    try { return JSON.parse(rawArgs); } catch { return undefined; }
  }
  if (typeof rawArgs === 'object') return rawArgs;
  return undefined;
}

function isPrivateRealDir(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    return false;
  }
  return true;
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function readMarkerTimestamp(filePath, stat) {
  if (!stat || stat.size <= 0 || stat.size > 64) return Number.NaN;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function unlinkWithSharingRetry(targetPath, budgetMs = 250) {
  const until = performance.now() + budgetMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
      if (waitForSharingRetry(error, retryUntil)) continue;
      throw error;
    }
  }
}

function writeExclusiveWithSharingRetry(targetPath, payload, budgetMs = 250) {
  const until = performance.now() + budgetMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      fs.writeFileSync(targetPath, payload, { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
      if (waitForSharingRetry(error, retryUntil)) continue;
      throw error;
    }
  }
}

function renameWithSharingRetry(fromPath, toPath, budgetMs = 250) {
  const until = performance.now() + budgetMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (error) {
      const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
      if (waitForSharingRetry(error, retryUntil)) continue;
      throw error;
    }
  }
}

function isAutoStartMarkerExpired(stat, parsedTs, now) {
  const mtimeAge = now - stat.mtimeMs;
  if (mtimeAge >= AUTOSTART_COOLDOWN_MS || mtimeAge < -AUTOSTART_FUTURE_SKEW_MS) return true;
  if (Number.isSafeInteger(parsedTs) && parsedTs > 0) {
    const tsAge = now - parsedTs;
    return tsAge >= AUTOSTART_COOLDOWN_MS || tsAge < -AUTOSTART_FUTURE_SKEW_MS;
  }
  return false;
}

function removeExpiredAutoStartMarker(dir, name, now) {
  const file = path.join(dir, name);
  const expired = () => {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() &&
      isAutoStartMarkerExpired(stat, readMarkerTimestamp(file, stat), now);
  };
  if (!expired()) return false;
  // Both takeover and cleanup must recheck after winning exclusive access.
  // Abandoned guards are pruned once stale here or with the hook's other temporary files.
  const guard = path.join(dir, '.tmp-' + name);
  const guardToken = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const isGuardStale = stat => stat.isFile() && !stat.isSymbolicLink() &&
    (now - stat.mtimeMs > AUTOSTART_GUARD_STALE_MS || stat.mtimeMs - now > AUTOSTART_FUTURE_SKEW_MS);
  const tryCreateGuard = () => {
    try {
      writeExclusiveWithSharingRetry(guard, guardToken, 250);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  };
  const acquireGuard = () => {
    if (tryCreateGuard()) return true;
    let stat;
    try {
      stat = fs.lstatSync(guard);
    } catch (statError) {
      if (statError.code !== 'ENOENT') throw statError;
      return tryCreateGuard();
    }
    if (!isGuardStale(stat)) return false;
    const reclaimed = path.join(dir, `.tmp-reclaimed-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    try {
      renameWithSharingRetry(guard, reclaimed, 250);
    } catch (renameError) {
      if (renameError.code === 'ENOENT') return false;
      throw renameError;
    }
    let reclaimedStat;
    try {
      reclaimedStat = fs.lstatSync(reclaimed);
    } catch (statError) {
      if (statError.code === 'ENOENT') return false;
      throw statError;
    }
    if (!isGuardStale(reclaimedStat)) {
      try { fs.linkSync(reclaimed, guard); } catch { /* ignore EEXIST or unsupported FS */ }
      try { unlinkWithSharingRetry(reclaimed, 250); } catch { /* best effort */ }
      return false;
    }
    try { unlinkWithSharingRetry(reclaimed, 250); } catch { /* best effort */ }
    return tryCreateGuard();
  };
  if (!acquireGuard()) return false;
  try {
    if (!expired()) return false;
    unlinkWithSharingRetry(file, 250);
    return true;
  } finally {
    try {
      const currentStat = fs.lstatSync(guard);
      if (currentStat.isFile() && !currentStat.isSymbolicLink() && currentStat.size <= 128) {
        if (fs.readFileSync(guard, 'utf8').trim() === guardToken) {
          unlinkWithSharingRetry(guard, 250);
        }
      }
    } catch { /* best effort */ }
  }
}

function claimAutoStartCooldown({ stateDir, lsKey, now }) {
  const { root, dir } = callersDirPaths(stateDir);
  try {
    if (!isPrivateRealDir(root)) return false;
  } catch {
    return false;
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') return false;
  }
  try {
    if (!isPrivateRealDir(dir)) return false;
  } catch {
    return false;
  }
  const markerName = `autostart-${lsKey}.lock`;
  const markerPath = path.join(dir, markerName);
  const payload = `${now}\n`;

  const tryCreate = () => {
    try {
      writeExclusiveWithSharingRetry(markerPath, payload, 250);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      return false;
    }
  };

  let claimed = tryCreate();
  if (claimed === null) {
    try {
      if (!removeExpiredAutoStartMarker(dir, markerName, now)) return false;
      claimed = tryCreate() === true;
    } catch {
      return false;
    }
  }
  if (!claimed) return false;

  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === markerName || !AUTOSTART_MARKER_RE.test(name)) continue;
      try { removeExpiredAutoStartMarker(dir, name, now); } catch { /* concurrent claim */ }
    }
  } catch { /* best-effort cleanup of expired autostart markers */ }
  return true;
}

function buildAutoStartEnv({ env, stateDir, lsAddress, csrfToken, platform = process.platform }) {
  const childEnv = scrubChildEnv(env);
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (
      upper === 'MULTI_AGENT_BRIDGE_STATE_DIR' ||
      upper === 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN' ||
      upper === 'MULTI_AGENT_BRIDGE_LOG'
    ) {
      delete childEnv[key];
    }
  }
  childEnv.MULTI_AGENT_BRIDGE_STATE_DIR = stateDir;
  childEnv.ANTIGRAVITY_LS_ADDRESS = lsAddress;
  childEnv.ANTIGRAVITY_CSRF_TOKEN = csrfToken;

  for (const pathKey of ['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_AGENTAPI_EXE', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN']) {
    const raw = readEnvLast(env, pathKey, platform);
    if (typeof raw === 'string' && !/[\r\n\0]/.test(raw)) {
      const trimmed = raw.trim();
      if (trimmed && isLocalAbsolutePath(trimmed, platform)) {
        childEnv[pathKey] = trimmed;
      }
    }
  }
  const rawLog = readEnvLast(env, 'MULTI_AGENT_BRIDGE_LOG', platform);
  if (typeof rawLog === 'string' && !/[\r\n\0]/.test(rawLog)) {
    const trimmed = rawLog.trim();
    if (trimmed) childEnv.MULTI_AGENT_BRIDGE_LOG = trimmed;
  }
  return childEnv;
}

function maybeAutoStartHost({ stateDir, env, spawnImpl, now = Date.now(), platform = process.platform }) {
  const rawLsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
  const rawCsrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform);
  if (typeof rawLsAddress !== 'string' || typeof rawCsrfToken !== 'string') return false;
  if (/[\r\n\0]/.test(rawLsAddress) || /[\r\n\0]/.test(rawCsrfToken)) return false;
  const trimmedLsAddress = rawLsAddress.trim();
  const csrfToken = rawCsrfToken.trim();
  if (!trimmedLsAddress || !csrfToken) return false;
  let validLsAddress;
  try {
    validLsAddress = validateLoopbackAddress(trimmedLsAddress).address;
    validateCsrfToken(csrfToken);
  } catch {
    return false;
  }
  const lsKey = computeLsKey(validLsAddress, csrfToken);
  let reg;
  try {
    reg = inspectAntigravityHostRegistrySync({ stateDir });
  } catch (error) {
    if (error?.code !== 'HOST_JSON_CORRUPT') throw error;
    reg = { exists: false, live: [], dead: [] };
  }
  if (reg.live.some(host => host.lsKey === lsKey && host.callerRoles)) return false;
  if (!claimAutoStartCooldown({ stateDir, lsKey, now })) return false;
  const hostScript = fileURLToPath(HOST_SCRIPT_URL);
  const spawnCwd = process.platform === 'win32'
    ? path.parse(path.resolve(hostScript)).root
    : path.dirname(hostScript);
  const childEnv = buildAutoStartEnv({
    env,
    stateDir,
    lsAddress: validLsAddress,
    csrfToken,
    platform,
  });
  const child = spawnImpl(process.execPath, [hostScript], {
    cwd: spawnCwd,
    env: childEnv,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child?.on?.('error', () => {});
  child?.unref?.();
  return true;
}

function claimDeadHostNoticeOnce({ stateDir, now }) {
  const reg = inspectAntigravityHostRegistrySync({ stateDir });
  if (reg.live.length > 0) return false;
  const { root, dir } = callersDirPaths(stateDir);
  if (!isPrivateRealDir(root)) return false;
  if (reg.exists && reg.dead.length > 0) {
    const deadGeneration = reg.dead[0].generation.toLowerCase();
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') return false;
    }
    if (!isPrivateRealDir(dir)) return false;
    const markerName = `dead-host-${deadGeneration}.notified`;
    const markerPath = path.join(dir, markerName);
    try {
      fs.writeFileSync(markerPath, `${now}\n`, { flag: 'wx', mode: 0o600 });
    } catch {
      // EEXIST means this dead-host generation was already notified; any other error fails open.
      return false;
    }
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name !== markerName && DEAD_HOST_MARKER_RE.test(name)) {
          try { fs.unlinkSync(path.join(dir, name)); } catch { /* ignore */ }
        }
      }
    } catch { /* best-effort cleanup of older dead-host markers */ }
    clearAntigravityHostLsExited(stateDir);
    return true;
  }
  return claimAntigravityHostLsExitedOnce({ stateDir });
}

function isSubagentHookPayload(payload, conversationId) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id && (hasAntigravitySubagentMetadata(payload) || hasAntigravitySubagentMetadata(payload.metadata))) {
    return true;
  }
  try {
    assertNotAntigravitySubagent(payload, id);
    assertNotAntigravitySubagent(payload.metadata, id);
    return false;
  } catch {
    return true;
  }
}

export async function runAntigravityCallerHook({
  stdin = process.stdin,
  stdout = process.stdout,
  env = process.env,
  argv = process.argv.slice(2),
  now = Date.now(),
  configUrl,
  spawnImpl = spawn,
  platform = process.platform,
} = {}) {
  let isPreToolUse = Array.isArray(argv) && argv.includes('--event=PreToolUse');
  let isSubagentPayload = false;
  let observedEvent = null;
  let hookStateDir;
  let pinned;
  const getPinned = () => pinned ??= readAntigravityHostPins(configUrl);
  let stage = 'stdin_read';
  let outputText = '{}\n';
  try {
    if (!hasUnsafeNodeDebug(env, { platform })) {
      const raw = await readBoundedStream(stdin, MAX_STDIN_BYTES);
      if (raw.trim()) {
        stage = 'json_parse';
        const payload = JSON.parse(raw);
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const fallbackEvent = isPreToolUse ? 'PreToolUse' : 'PreInvocation';
          const rawEvent = payload.hookEventName ?? payload.hook_event_name ?? payload.event ?? fallbackEvent;
          const event = typeof rawEvent === 'string' && rawEvent.trim() ? rawEvent.trim() : fallbackEvent;
          observedEvent = event;
          if (event === 'PreToolUse') isPreToolUse = true;
          const conversationId = payload.conversationId ?? payload.conversation_id;
          isSubagentPayload = isSubagentHookPayload(payload, conversationId);
          if (isSubagentPayload ? event === 'PreToolUse'
            : typeof conversationId === 'string' && conversationId.trim() && ALLOWED_HOOK_EVENTS.has(event)) {
            const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
            const toolCall = (payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall))
              ? payload.toolCall
              : (payload.tool_call && typeof payload.tool_call === 'object' && !Array.isArray(payload.tool_call))
                ? payload.tool_call
                : undefined;
            const toolCallId = toolCall?.id ?? payload.toolCallId ?? payload.tool_call_id ?? payload.toolUseId ?? payload.tool_use_id;
            let toolName = toolCall?.name ?? payload.toolName ?? payload.tool_name;
            let rawArgs = toolCall?.args ?? toolCall?.arguments ?? payload.toolInput ?? payload.tool_input;
            let shouldRecord = true;

            if (event === 'PreToolUse') {
              if (toolName === 'call_mcp_tool') {
                const wrapperArgs = parseArgs(rawArgs);
                if (!wrapperArgs || typeof wrapperArgs !== 'object' || Array.isArray(wrapperArgs)) {
                  shouldRecord = false;
                } else {
                  const serverName = wrapperArgs.ServerName ?? wrapperArgs.serverName;
                  // Fail closed when ServerName is missing, non-string, or not in the exact allowlist.
                  if (typeof serverName !== 'string' || !BRIDGE_SERVER_NAMES.has(serverName)) {
                    shouldRecord = false;
                  } else {
                    const unwrappedTool = wrapperArgs.ToolName ?? wrapperArgs.toolName;
                    const normalizedTool = normalizeBridgeToolName(unwrappedTool);
                    if (!normalizedTool) {
                      shouldRecord = false;
                    } else {
                      toolName = normalizedTool;
                      rawArgs = wrapperArgs.Arguments ?? wrapperArgs.arguments;
                    }
                  }
                }
              } else {
                const normalizedTool = normalizeBridgeToolName(toolName);
                if (!normalizedTool) {
                  shouldRecord = false;
                } else {
                  toolName = normalizedTool;
                }
              }
            }

            if (shouldRecord) {
              const parsedArgs = parseArgs(rawArgs);
              const isEmptyRawArgs = rawArgs === undefined || rawArgs === null || (typeof rawArgs === 'string' && !rawArgs.trim());
              const argsHash = event === 'PreToolUse'
                ? (parsedArgs !== undefined
                  ? hashAntigravityArgs(parsedArgs)
                  : (isEmptyRawArgs ? hashAntigravityArgs({}) : undefined))
                : undefined;
              const normalizedToolCallId = typeof toolCallId === 'string' && toolCallId.trim() ? toolCallId.trim() : undefined;
              if (isSubagentPayload) {
                if (normalizedToolCallId || (toolName && argsHash)) {
                  stage = 'state_dir';
                  hookStateDir = resolveHookStateDir(env, getPinned, platform);
                  stage = 'record_failed';
                  recordDeniedAntigravityCall({
                    stateDir: hookStateDir,
                    toolCallId: normalizedToolCallId,
                    toolName: event === 'PreToolUse' ? toolName : undefined,
                    argsHash,
                    now,
                  });
                }
              } else {
                stage = 'state_dir';
                hookStateDir = resolveHookStateDir(env, getPinned, platform);
                stage = 'record_failed';
                recordAntigravityCaller({
                  stateDir: hookStateDir,
                  conversationId,
                  toolCallId: normalizedToolCallId,
                  toolName: event === 'PreToolUse' ? toolName : undefined,
                  argsHash,
                  cwd,
                  event,
                  now,
                });
              }
            }
          }
        }
      }

      // Opportunistic auto-start (when LS env vars are present) or one-time dead-host notice
      // (SessionStart / PreInvocation ONLY, never PreToolUse).
      try {
        const rawLsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
        const rawCsrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform);
        const hasLsEnv = Boolean(
          typeof rawLsAddress === 'string' && rawLsAddress.trim() &&
          typeof rawCsrfToken === 'string' && rawCsrfToken.trim(),
        );
        if (hasLsEnv && !isSubagentPayload && readEnvLast(env, 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST', platform) !== 'off' &&
            getPinned().MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST !== 'off') {
          const hostStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned, platform);
          maybeAutoStartHost({ stateDir: hostStateDir, env, spawnImpl, now, platform });
        } else if (!hasLsEnv && !isSubagentPayload && !isPreToolUse && (observedEvent === 'SessionStart' || observedEvent === 'PreInvocation')) {
          const hostStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned, platform);
          if (claimDeadHostNoticeOnce({ stateDir: hostStateDir, now })) {
            outputText = `${JSON.stringify({
              injectSteps: [{ systemMessage: { systemMessage: DEAD_HOST_NOTICE } }],
            })}\n`;
          }
        }
      } catch {
        // Best-effort self-healing must never interfere with Antigravity hooks.
      }
    }
  } catch (error) {
    // Fail open: emit one redacted diagnostic event only if stateDir already exists and NODE_DEBUG is safe.
    try {
      if (!hasUnsafeNodeDebug(env, { platform })) {
        const diagStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned, platform);
        if (diagStateDir) {
          const stat = fs.lstatSync(diagStateDir);
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            diagEvent({
              comp: 'ag_hook',
              lvl: 'error',
              op: 'hook',
              phase: 'record',
              app: 'antigravity',
              ok: false,
              reason: reasonOf(error),
              ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
              detail: stage,
            }, { stateDir: diagStateDir, env });
          }
        }
      }
    } catch {
      // Fail open silently: never interfere with Antigravity sessions or permission policies.
    }
  }
  if (!isPreToolUse) {
    writeStdoutSafely(stdout, outputText);
  }
}

function writeStdoutSafely(stdout, text) {
  if (!stdout || stdout.destroyed || stdout.writableEnded) return;
  let detached = false;
  let detachTimer = null;
  const scheduleDetach = () => {
    if (detached || detachTimer) return;
    // Node's Writable onwriteError invokes write callbacks before emitting 'error'
    // on process.nextTick; defer detachment to setImmediate so async EPIPE never escapes.
    detachTimer = setImmediate(() => {
      detachTimer = null;
      if (detached) return;
      detached = true;
      stdout.off?.('error', ignoreStdoutError);
    });
    detachTimer.unref?.();
  };
  const ignoreStdoutError = () => {
    scheduleDetach();
  };
  stdout.on?.('error', ignoreStdoutError);
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    scheduleDetach();
  };
  try {
    stdout.write(text, done);
  } catch {
    done();
  }
}

if (isMainModule(import.meta.url)) {
  releaseOwnCwd(import.meta.url);
  process.stdout.on('error', () => {});
  await runAntigravityCallerHook();
}
