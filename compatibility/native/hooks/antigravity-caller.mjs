#!/usr/bin/env node
// Antigravity hook script (SessionStart, PreInvocation, PreToolUse) that records
// the active conversation identity into the lock-free shared bridge caller store.
// Fails open silently: PreToolUse emits empty stdout "" (so Antigravity never interprets
// `{}` as an empty decision and denies the tool call), while SessionStart/PreInvocation emit `{}\n`.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalAbsolutePath, scrubChildEnv } from '../lib/child-env.mjs';
import { diagEvent } from '../lib/diagnostics.mjs';
import { isMainModule, releaseOwnCwd } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug } from '../lib/node-debug.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { readBoundedJson } from '../lib/state-files.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import {
  assertNotAntigravitySubagent,
  BRIDGE_SERVER_NAMES,
  callersDirPaths,
  hashAntigravityArgs,
  normalizeBridgeToolName,
  recordAntigravityCaller,
} from '../lib/providers/antigravity/caller.mjs';
import { validateLoopbackAddress } from '../lib/providers/antigravity/client.mjs';
import { computeLsKey, inspectAntigravityHostRegistrySync } from '../lib/providers/antigravity/host.mjs';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../config/mcp-source.json', import.meta.url);
const HOST_SCRIPT_URL = new URL('../scripts/antigravity-host.mjs', import.meta.url);
const ALLOWED_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PreToolUse']);
const DEAD_HOST_MARKER_RE = /^dead-host-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.notified$/;
const AUTOSTART_MARKER_RE = /^autostart-[0-9a-f]{16}\.lock$/;
const AUTOSTART_COOLDOWN_MS = 30_000;
const DEAD_HOST_NOTICE = 'Multi-Agent Bridge notice: the previously running Antigravity bridge host exited (for example after a Language Server restart), so peer apps cannot reach this session. If peer communication is needed, restart it in the background with: node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs';

function readPinnedHookConfig(configUrl = STAGED_MCP_CONFIG_URL) {
  try {
    const file = configUrl instanceof URL ? fileURLToPath(configUrl) : String(configUrl);
    const parentStat = fs.lstatSync(path.dirname(file));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return {};
    const parsed = readBoundedJson(file, MAX_CONFIG_BYTES, {
      invalid: () => new Error('Invalid staged MCP config.'),
      validate: value => value,
    });
    const pinned = parsed?.mcpServers?.['multi-agent-bridge']?.env;
    const stateDir = pinned?.MULTI_AGENT_BRIDGE_STATE_DIR;
    return {
      stateDir: isLocalAbsolutePath(stateDir) && !stateDir.includes('${') ? stateDir : undefined,
      hostDisabled: pinned?.MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST === 'off',
    };
  } catch {
    // Missing or unreadable staged config falls back to normal defaultStateDir resolution.
  }
  return {};
}

function resolveHookStateDir(env, getPinned) {
  const stateDir = readEnvLast(env, 'MULTI_AGENT_BRIDGE_STATE_DIR') || getPinned().stateDir;
  return defaultStateDir({ env: { ...env, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir } });
}

function readBoundedStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      if (error) reject(error);
      else resolve(value);
    };
    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('Hook stdin payload exceeded size limit.'));
        stream.destroy?.();
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', error => finish(error));
    stream.on('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        finish(null, text);
      } catch (error) {
        finish(error);
      }
    });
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

function readEnvLast(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (process.platform !== 'win32') return env[name];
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

function isAutoStartMarkerExpired(stat, parsedTs, now) {
  const mtimeAge = now - stat.mtimeMs;
  if (Number.isSafeInteger(parsedTs) && parsedTs > 0) {
    return (now - parsedTs) >= AUTOSTART_COOLDOWN_MS || mtimeAge >= AUTOSTART_COOLDOWN_MS;
  }
  return mtimeAge >= AUTOSTART_COOLDOWN_MS;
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
      fs.writeFileSync(markerPath, payload, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      return false;
    }
  };

  let claimed = tryCreate();
  if (claimed === null) {
    try {
      const stat = fs.lstatSync(markerPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      const parsedTs = readMarkerTimestamp(markerPath, stat);
      if (!isAutoStartMarkerExpired(stat, parsedTs, now)) return false;
      const stalePath = path.join(dir, `.tmp-autostart-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        fs.renameSync(markerPath, stalePath);
      } catch {
        return false;
      }
      try { fs.unlinkSync(stalePath); } catch { /* ignore */ }
      claimed = tryCreate() === true;
    } catch {
      return false;
    }
  }
  if (!claimed) return false;

  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === markerName || !AUTOSTART_MARKER_RE.test(name)) continue;
      const otherPath = path.join(dir, name);
      try {
        const stat = fs.lstatSync(otherPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const parsedTs = readMarkerTimestamp(otherPath, stat);
        if (isAutoStartMarkerExpired(stat, parsedTs, now)) {
          try { fs.unlinkSync(otherPath); } catch { /* ignore */ }
        }
      } catch { /* ignore concurrent unlink */ }
    }
  } catch { /* best-effort cleanup of expired autostart markers */ }
  return true;
}

function buildAutoStartEnv({ env, stateDir, lsAddress, csrfToken }) {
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
    const raw = readEnvLast(env, pathKey);
    if (typeof raw === 'string' && !/[\r\n\0]/.test(raw)) {
      const trimmed = raw.trim();
      if (trimmed && isLocalAbsolutePath(trimmed)) {
        childEnv[pathKey] = trimmed;
      }
    }
  }
  const rawLog = readEnvLast(env, 'MULTI_AGENT_BRIDGE_LOG');
  if (typeof rawLog === 'string' && !/[\r\n\0]/.test(rawLog)) {
    const trimmed = rawLog.trim();
    if (trimmed) childEnv.MULTI_AGENT_BRIDGE_LOG = trimmed;
  }
  return childEnv;
}

function maybeAutoStartHost({ stateDir, env, spawnImpl, now = Date.now() }) {
  const rawLsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS');
  const rawCsrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN');
  if (typeof rawLsAddress !== 'string' || typeof rawCsrfToken !== 'string') return false;
  if (/[\r\n\0]/.test(rawLsAddress) || /[\r\n\0]/.test(rawCsrfToken)) return false;
  const trimmedLsAddress = rawLsAddress.trim();
  const csrfToken = rawCsrfToken.trim();
  if (!trimmedLsAddress || !csrfToken) return false;
  let validLsAddress;
  try {
    validLsAddress = validateLoopbackAddress(trimmedLsAddress).address;
  } catch {
    return false;
  }
  const lsKey = computeLsKey(validLsAddress, csrfToken);
  const reg = inspectAntigravityHostRegistrySync({ stateDir });
  if (reg.live.some(host => host.lsKey === lsKey)) return false;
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
  if (!reg.exists || reg.live.length > 0 || reg.dead.length === 0) return false;
  const deadGeneration = reg.dead[0].generation.toLowerCase();
  const { root, dir } = callersDirPaths(stateDir);
  if (!isPrivateRealDir(root)) return false;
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
  return true;
}

function isSubagentHookPayload(payload, conversationId) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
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
  configUrl = STAGED_MCP_CONFIG_URL,
  spawnImpl = spawn,
} = {}) {
  let isPreToolUse = Array.isArray(argv) && argv.includes('--event=PreToolUse');
  let isSubagentPayload = false;
  let observedEvent = null;
  let hookStateDir;
  let pinned;
  const getPinned = () => pinned ??= readPinnedHookConfig(configUrl);
  let stage = 'stdin_read';
  let outputText = '{}\n';
  try {
    if (!hasUnsafeNodeDebug(env)) {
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
          if (!isSubagentPayload && typeof conversationId === 'string' && conversationId.trim() && ALLOWED_HOOK_EVENTS.has(event)) {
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
              stage = 'state_dir';
              hookStateDir = resolveHookStateDir(env, getPinned);
              stage = 'record_failed';
              recordAntigravityCaller({
                stateDir: hookStateDir,
                conversationId,
                toolCallId: typeof toolCallId === 'string' ? toolCallId : undefined,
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

      // Opportunistic auto-start (when LS env vars are present) or one-time dead-host notice
      // (SessionStart / PreInvocation ONLY, never PreToolUse).
      try {
        const rawLsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS');
        const rawCsrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN');
        const hasLsEnv = Boolean(
          typeof rawLsAddress === 'string' && rawLsAddress.trim() &&
          typeof rawCsrfToken === 'string' && rawCsrfToken.trim(),
        );
        if (hasLsEnv && readEnvLast(env, 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST') !== 'off' && !getPinned().hostDisabled) {
          const hostStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned);
          maybeAutoStartHost({ stateDir: hostStateDir, env, spawnImpl, now });
        } else if (!hasLsEnv && !isSubagentPayload && !isPreToolUse && (observedEvent === 'SessionStart' || observedEvent === 'PreInvocation')) {
          const hostStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned);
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
      if (!hasUnsafeNodeDebug(env)) {
        const diagStateDir = hookStateDir ?? resolveHookStateDir(env, getPinned);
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
