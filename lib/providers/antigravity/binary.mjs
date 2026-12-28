// Locate the Antigravity CLI executable (agy / agentapi) without a shell.
// Windows `agentapi.bat` shims cannot be spawned safely without shell:true, so parse the
// shim conservatively to resolve its native `.exe` target and fail closed if unparseable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalAbsolutePath, WIN32_DRIVE_ABS } from '../../child-env.mjs';
import { failure } from '../../outcome.mjs';

export const ANTIGRAVITY_MAX_ARG_UNITS = 16_000;
export const ANTIGRAVITY_MAX_WIN32_CMDLINE_UNITS = 32_000;

const SHELL_METACHARS = /[&|<>^;!\0`]/;
const QUOTED_TARGET_FORBIDDEN = /[|<>%\0`*?]/;
const HARMLESS_BAT_LINE = /^(?:@?echo\s+off|@?setlocal|@?endlocal|rem(?:\s.*)?|::.*)$/i;
const BAT_COMMAND_LINE = /^@?(?:"([^"\r\n\0]+)"|((?:[A-Za-z]:\\|%~?dp0%?\\?)[^\s"\r\n\0()]+))(?:\s+(agentapi))?(?:\s+%\*)?\s*$/i;

function defaultFileProbe(platform) {
  return candidate => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
      if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch (error) {
      if (platform === 'win32' && error?.code === 'EACCES' && /\.exe$/i.test(candidate)) {
        try {
          const lstat = fs.lstatSync(candidate);
          if (lstat.isSymbolicLink() && !lstat.isDirectory()) {
            fs.accessSync(candidate, fs.constants.F_OK);
            return true;
          }
        } catch {
          return false;
        }
      }
      return false;
    }
  };
}

function readShim(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 8192) return null;
    const buffer = Buffer.alloc(8193);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytesRead > 8192) return null;
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(descriptor);
  }
}

function prefixArgsForCommand(command, pathMod) {
  return pathMod.basename(command).toLowerCase().startsWith('agentapi') ? [] : ['agentapi'];
}

function parseBatShim(shimPath, { exists, read }) {
  let content;
  try {
    content = read(shimPath);
  } catch {
    return null;
  }
  if (typeof content !== 'string' || !content.trim() || content.includes('\0')) return null;
  let matched = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || HARMLESS_BAT_LINE.test(line)) continue;
    if (matched) return null; // Refuse multi-command shims.
    const execMatch = BAT_COMMAND_LINE.exec(line);
    if (!execMatch) return null;
    const isQuoted = execMatch[1] !== undefined;
    if (!isQuoted && SHELL_METACHARS.test(line)) return null;
    matched = {
      rawTarget: isQuoted ? execMatch[1] : execMatch[2],
      isQuoted,
      hasAgentapiToken: Boolean(execMatch[3]),
    };
  }
  if (!matched) return null;
  let target = matched.rawTarget;
  if (/^%~?dp0%?/i.test(target)) {
    const shimDir = path.win32.dirname(shimPath);
    const rest = target.replace(/^%~?dp0%?[\\/]*/i, '');
    if (!rest || QUOTED_TARGET_FORBIDDEN.test(rest) || (!matched.isQuoted && SHELL_METACHARS.test(rest)) || /^[A-Za-z]:/.test(rest) || path.win32.isAbsolute(rest)) {
      return null;
    }
    target = path.win32.resolve(shimDir, rest);
  } else if (matched.isQuoted
    ? QUOTED_TARGET_FORBIDDEN.test(target)
    : (QUOTED_TARGET_FORBIDDEN.test(target) || SHELL_METACHARS.test(target))) {
    return null;
  }
  if (target.includes('\0')) return null;
  target = path.win32.normalize(target);
  if (!WIN32_DRIVE_ABS.test(target) || !/\.exe$/i.test(target)) return null;
  if (!exists(target)) return null;
  const prefixArgs = matched.hasAgentapiToken ? ['agentapi'] : prefixArgsForCommand(target, path.win32);
  return { command: target, prefixArgs };
}

function resolveExplicitCandidate(candidate, { platform, pathMod, probe, read }) {
  if (!isLocalAbsolutePath(candidate, platform)) return null;
  if (!probe(candidate)) return null;
  if (platform === 'win32' && /\.(?:bat|cmd)$/i.test(candidate)) {
    return parseBatShim(candidate, { exists: probe, read });
  }
  if (platform === 'win32' && !/\.exe$/i.test(candidate)) return null;
  return { command: candidate, prefixArgs: prefixArgsForCommand(candidate, pathMod) };
}

function readEnvVar(env, name, platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return env[name];
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function resolveDefaultHomeDir(env, platform) {
  const candidates = platform === 'win32'
    ? [readEnvVar(env, 'USERPROFILE', platform), readEnvVar(env, 'HOME', platform)]
    : [readEnvVar(env, 'HOME', platform), readEnvVar(env, 'USERPROFILE', platform)];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && isLocalAbsolutePath(trimmed, platform)) return trimmed;
    }
  }
  return env === process.env ? os.homedir() : '';
}

function normalizePathSegment(segment, platform) {
  if (platform !== 'win32') return segment;
  let cleaned = segment.trim();
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

export function resolveAntigravityExecutable({
  env = process.env,
  homeDir,
  platform = process.platform,
  exists,
  read = readShim,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const probe = exists ?? defaultFileProbe(platform);
  const resolvedHomeDir = homeDir !== undefined ? homeDir : resolveDefaultHomeDir(env, platform);
  const override = readEnvVar(env, 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN', platform);
  if (override) {
    return resolveExplicitCandidate(typeof override === 'string' ? override.trim() : override, { platform, pathMod, probe, read });
  }

  const ambientExe = readEnvVar(env, 'ANTIGRAVITY_AGENTAPI_EXE', platform);
  if (ambientExe) {
    const resolvedAmbient = resolveExplicitCandidate(typeof ambientExe === 'string' ? ambientExe.trim() : ambientExe, { platform, pathMod, probe, read });
    if (resolvedAmbient) return resolvedAmbient;
  }

  const rawPathVal = readEnvVar(env, 'PATH', platform);
  const rawPath = typeof rawPathVal === 'string' ? rawPathVal : '';
  const pathDirs = rawPath
    .split(platform === 'win32' ? ';' : ':')
    .map(segment => normalizePathSegment(segment, platform))
    .filter(directory => isLocalAbsolutePath(directory, platform));

  const hasValidHomeDir = typeof resolvedHomeDir === 'string' && isLocalAbsolutePath(resolvedHomeDir, platform);

  if (platform === 'win32') {
    if (hasValidHomeDir) {
      for (const surface of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
        const defaultBat = pathMod.join(resolvedHomeDir, '.gemini', surface, 'bin', 'agentapi.bat');
        if (probe(defaultBat)) {
          const parsed = parseBatShim(defaultBat, { exists: probe, read });
          if (parsed) return parsed;
        }
      }
      const defaultAgy = pathMod.join(resolvedHomeDir, '.gemini', 'bin', 'agy.exe');
      if (probe(defaultAgy)) return { command: defaultAgy, prefixArgs: ['agentapi'] };
    }
    const rawLocalAppData = readEnvVar(env, 'LOCALAPPDATA', platform);
    const localAppData = typeof rawLocalAppData === 'string' ? rawLocalAppData.trim() : '';
    if (localAppData && isLocalAbsolutePath(localAppData, platform)) {
      const localAppDataAgy = pathMod.join(localAppData, 'agy', 'bin', 'agy.exe');
      if (probe(localAppDataAgy)) return { command: localAppDataAgy, prefixArgs: ['agentapi'] };
    }
    for (const directory of pathDirs) {
      const agy = pathMod.join(directory, 'agy.exe');
      if (probe(agy)) return { command: agy, prefixArgs: ['agentapi'] };
      const agentapi = pathMod.join(directory, 'agentapi.exe');
      if (probe(agentapi)) return { command: agentapi, prefixArgs: [] };
      for (const shimName of ['agy.cmd', 'agy.bat', 'agentapi.cmd', 'agentapi.bat']) {
        const shim = pathMod.join(directory, shimName);
        if (probe(shim)) {
          const parsed = parseBatShim(shim, { exists: probe, read });
          if (parsed) return parsed;
        }
      }
    }
    return null;
  }

  if (hasValidHomeDir) {
    const defaultAgy = pathMod.join(resolvedHomeDir, '.gemini', 'bin', 'agy');
    if (probe(defaultAgy)) return { command: defaultAgy, prefixArgs: ['agentapi'] };
    for (const surface of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
      const defaultAgentapi = pathMod.join(resolvedHomeDir, '.gemini', surface, 'bin', 'agentapi');
      if (probe(defaultAgentapi)) return { command: defaultAgentapi, prefixArgs: [] };
    }
  }
  for (const directory of pathDirs) {
    const agy = pathMod.join(directory, 'agy');
    if (probe(agy)) return { command: agy, prefixArgs: ['agentapi'] };
    const agentapi = pathMod.join(directory, 'agentapi');
    if (probe(agentapi)) return { command: agentapi, prefixArgs: [] };
  }
  return null;
}

function quoteWin32ArgLength(arg) {
  const str = String(arg);
  if (str.length === 0) return 2;
  if (!/[ \t"]/.test(str)) return str.length;
  let length = 2;
  let backslashes = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      length += backslashes * 2 + 2;
      backslashes = 0;
    } else {
      length += backslashes + 1;
      backslashes = 0;
    }
  }
  length += backslashes * 2;
  return length;
}

export function estimateWin32CommandLineLength(command, args = []) {
  const parts = [command, ...args];
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) total += 1;
    total += quoteWin32ArgLength(parts[i]);
  }
  return total;
}

export function validateAntigravityMessageArgs(text, { platform = process.platform, command, args } = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw failure('Message text must be a non-empty string.', 'invalid_argument');
  }
  if (!text.isWellFormed()) {
    throw failure('Message text contains invalid Unicode. Correct it before sending.', 'invalid_argument');
  }
  if (text.includes('\0')) {
    throw failure('Message text cannot contain NUL characters for Antigravity delivery.', 'invalid_argument');
  }
  if (platform === 'win32') {
    if (text.length > ANTIGRAVITY_MAX_ARG_UNITS) {
      throw failure(
        `Message exceeds the Windows Antigravity argument limit of ${ANTIGRAVITY_MAX_ARG_UNITS.toLocaleString('en-US')} UTF-16 units including the bridge wrapper.`,
        'queued_message_too_long',
      );
    }
    const estimated = command !== undefined
      ? estimateWin32CommandLineLength(command, args ?? [text])
      : estimateWin32CommandLineLength('C:\\Program Files\\Antigravity\\agy.exe', [
          'agentapi',
          'send-message',
          '--title=' + 'x'.repeat(120),
          'x'.repeat(512),
          text,
        ]);
    if (estimated > ANTIGRAVITY_MAX_WIN32_CMDLINE_UNITS) {
      throw failure(
        'Message exceeds the Windows command-line length limit after argument quoting. Shorten the message and use a new ID.',
        'queued_message_too_long',
      );
    }
  }
}
