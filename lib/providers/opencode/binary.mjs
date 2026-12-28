// OpenCode v2 config directory and CLI binary discovery (diagnostics and installer helper).
// Honors last-key case-insensitive environment lookups on Windows so isolated test envs never leak host paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalAbsolutePath } from '../../child-env.mjs';

function envLookup(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return { present: false, value: '' };
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    const key = Object.keys(env).findLast(candidate => candidate.toUpperCase() === upper);
    if (key === undefined) return { present: false, value: '' };
    const raw = env[key];
    return { present: true, value: typeof raw === 'string' ? raw : '' };
  }
  if (!Object.hasOwn(env, name)) return { present: false, value: '' };
  const raw = env[name];
  return { present: true, value: typeof raw === 'string' ? raw : '' };
}

export function readEnv(env, name, platform = process.platform) {
  return envLookup(env, name, platform).value;
}

export function resolveHomeDir(env = process.env, { homeDir, platform = process.platform, fallbackToOsHome = true } = {}) {
  if (homeDir !== undefined) {
    return typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : null;
  }
  if (platform === 'win32') {
    const userProfile = envLookup(env, 'USERPROFILE', platform);
    if (userProfile.present) return userProfile.value.trim() || null;
    const home = envLookup(env, 'HOME', platform);
    if (home.present) return home.value.trim() || null;
  } else {
    const home = envLookup(env, 'HOME', platform);
    if (home.present) return home.value.trim() || null;
  }
  if (!fallbackToOsHome) return null;
  const detected = os.homedir();
  return typeof detected === 'string' && detected.trim() ? detected : null;
}

/**
 * Resolve OpenCode's configuration directory:
 * 1. OPENCODE_CONFIG_DIR
 * 2. XDG_CONFIG_HOME/opencode
 * 3. ~/.config/opencode
 */
function isSafeConfigDirPath(raw, platform) {
  if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return isLocalAbsolutePath(trimmed, platform) && !/^(\\\\|\/\/)/.test(trimmed) && !trimmed.includes('${');
}

export function resolveOpenCodeConfigDir(env = process.env, { homeDir, platform = process.platform, fallbackToOsHome = true } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rawExplicit = readEnv(env, 'OPENCODE_CONFIG_DIR', platform);
  if (isSafeConfigDirPath(rawExplicit, platform)) return rawExplicit.trim();
  const rawXdg = readEnv(env, 'XDG_CONFIG_HOME', platform);
  if (isSafeConfigDirPath(rawXdg, platform)) return pathMod.join(rawXdg.trim(), 'opencode');
  const home = resolveHomeDir(env, { homeDir, platform, fallbackToOsHome });
  if (!home || !isLocalAbsolutePath(home, platform)) return null;
  return pathMod.join(home, '.config', 'opencode');
}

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

/**
 * Locate an installed OpenCode CLI executable without invoking a shell.
 * Used for diagnostics and installer checks; OpenCode message delivery uses local HTTP directly.
 */
export function findOpenCodeBinary(env = process.env, { platform = process.platform, homeDir, exists } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const probe = exists ?? defaultFileProbe(platform);
  const override = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_BIN', platform).trim();
  if (override) {
    if (!isLocalAbsolutePath(override, platform)) return null;
    return probe(override) ? override : null;
  }

  const candidates = [];
  const home = resolveHomeDir(env, { homeDir, platform, fallbackToOsHome: env === process.env });
  if (home && isLocalAbsolutePath(home, platform)) {
    if (platform === 'win32') {
      candidates.push(
        pathMod.join(home, '.opencode', 'bin', 'opencode.exe'),
        pathMod.join(home, '.opencode', 'bin', 'opencode.cmd'),
      );
    } else {
      candidates.push(
        pathMod.join(home, '.opencode', 'bin', 'opencode'),
        pathMod.join(home, '.local', 'bin', 'opencode'),
      );
    }
  }

  if (platform === 'win32') {
    const appData = readEnv(env, 'APPDATA', platform).trim();
    if (appData && isLocalAbsolutePath(appData, platform)) {
      candidates.push(
        pathMod.join(appData, 'npm', 'opencode.exe'),
        pathMod.join(appData, 'npm', 'opencode.cmd'),
      );
    }
    const localAppData = readEnv(env, 'LOCALAPPDATA', platform).trim();
    if (localAppData && isLocalAbsolutePath(localAppData, platform)) {
      candidates.push(
        pathMod.join(localAppData, 'opencode', 'bin', 'opencode.exe'),
        pathMod.join(localAppData, 'Programs', 'OpenCode', 'opencode.exe'),
      );
    }
  }

  const rawPath = readEnv(env, 'PATH', platform);
  const pathDirs = rawPath
    .split(platform === 'win32' ? ';' : ':')
    .map(entry => {
      let cleaned = entry.trim();
      if (platform === 'win32' && cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      return cleaned;
    })
    .filter(directory => isLocalAbsolutePath(directory, platform));
  for (const directory of pathDirs) {
    if (platform === 'win32') {
      candidates.push(
        pathMod.join(directory, 'opencode.exe'),
        pathMod.join(directory, 'opencode.cmd'),
      );
    } else {
      candidates.push(pathMod.join(directory, 'opencode'));
    }
  }

  for (const candidate of candidates) {
    if (probe(candidate)) return candidate;
  }
  return null;
}
