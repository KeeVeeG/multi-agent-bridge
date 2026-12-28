// Locate the native Codex executable without a shell. `codex.cmd` shims cannot be spawned safely
// without shell:true, so resolve the vendored codex.exe from the @openai/codex package the shim runs.
// That package ships only bin/codex.js; the binary lives in an optional platform package installed under
// the alias names below (its optionalDependencies), which codex.js finds with Node's node_modules walk.
import fs from 'node:fs';
import path from 'node:path';
import { isLocalAbsolutePath } from '../../child-env.mjs';

const PLATFORMS = {
  x64: ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
  arm64: ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
};
const LAUNCHER = /"((?:%~?dp0%?|[A-Za-z]:[\\/])[^"\r\n\0]*[\\/]codex\.js)"/i;
// Volta's shim carries no path; its package image is <VOLTA_HOME>\tools\image\packages\<name>, and the source
// directory inside it depends on the package manager (npm: the root, pnpm: 5, yarn: lib).
const VOLTA_SOURCE_DIRS = ['', '5', 'lib'];

function defaultFileProbe(candidate, platform = process.platform) {
  try {
    return fs.statSync(candidate).isFile();
  } catch (error) {
    if (platform === 'win32' && error?.code === 'EACCES' && /\.exe$/i.test(candidate)) {
      try {
        const lstat = fs.lstatSync(candidate);
        if (lstat.isSymbolicLink() && !lstat.isDirectory()) {
          fs.accessSync(candidate, fs.constants.F_OK);
          return true;
        }
      } catch { return false; }
    }
    return false;
  }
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
  } finally { fs.closeSync(descriptor); }
}

// Package roots (the directories holding bin/codex.js) that the shim at `directory\codex.cmd` can belong to.
function packageRoots(directory, read, pathMod = path) {
  const roots = [];
  let shim = '';
  try {
    const readResult = read(pathMod.join(directory, 'codex.cmd'));
    if (readResult === null) return [];
    shim = readResult ?? '';
  } catch { /* unreadable: fall back to the npm layout */ }
  // npm (cmd-shim) writes %dp0%\node_modules\..., pnpm (@zkochan/cmd-shim) %~dp0\... or an absolute path.
  const launcher = LAUNCHER.exec(shim)?.[1];
  if (launcher) {
    const resolvedLauncher = /^%~?dp0%?/i.test(launcher)
      ? pathMod.join(directory, launcher.replace(/^%~?dp0%?[\\/]?/i, ''))
      : pathMod.normalize(launcher);
    roots.push(pathMod.dirname(pathMod.dirname(resolvedLauncher)));
  }
  if (/\bvolta run\b/i.test(shim) && pathMod.basename(directory).toLowerCase() === 'bin') {
    const image = pathMod.join(pathMod.dirname(directory), 'tools', 'image', 'packages', '@openai', 'codex');
    for (const source of VOLTA_SOURCE_DIRS) roots.push(pathMod.join(image, source, 'node_modules', '@openai', 'codex'));
  }
  roots.push(pathMod.join(directory, 'node_modules', '@openai', 'codex'));
  return roots;
}

// Walk up from the package like Node's resolver. Both targets are tried, the running architecture first: only the
// platform package matching the installing npm's CPU is present, and that can differ from this process's.
function vendored(root, arch, { exists, realpath, pathMod = path }) {
  let directory;
  try { directory = realpath(root); } catch { directory = root; }
  const targets = [arch, ...Object.keys(PLATFORMS).filter(key => key !== arch)].filter(key => PLATFORMS[key]).map(key => PLATFORMS[key]);
  for (;;) {
    if (pathMod.basename(directory) !== 'node_modules') {
      for (const [name, triple] of targets) {
        const candidate = pathMod.join(directory, 'node_modules', '@openai', name, 'vendor', triple, 'bin', 'codex.exe');
        if (exists(candidate)) return candidate;
      }
    }
    const parent = pathMod.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

export function readEnv(env, name, { caseInsensitive = process.platform === 'win32' } = {}) {
  if (!env || typeof env !== 'object') return undefined;
  if (!caseInsensitive) return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const key = Object.keys(env).findLast(k => k.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

function normalizePathEntry(segment, platform) {
  if (platform !== 'win32') return segment;
  let entry = segment.trim();
  if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
    entry = entry.slice(1, -1).trim();
  }
  return entry;
}

function probeDirectory(directory, { arch, exists, read, realpath, pathMod }) {
  const direct = pathMod.join(directory, 'codex.exe');
  if (exists(direct)) return direct;
  if (!exists(pathMod.join(directory, 'codex.cmd'))) return null;
  for (const root of packageRoots(directory, read, pathMod)) {
    const found = vendored(root, arch, { exists, realpath, pathMod });
    if (found) return found;
  }
  return null;
}

export function resolveCodexExecutable({ env = process.env, exists, read = readShim, realpath = fs.realpathSync,
  arch = process.arch, platform = process.platform } = {}) {
  const fileExists = exists ?? (candidate => defaultFileProbe(candidate, platform));
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const delimiter = isWin ? ';' : ':';
  const rawOverride = readEnv(env, 'MULTI_AGENT_BRIDGE_CODEX_BIN', { caseInsensitive: isWin });
  const override = typeof rawOverride === 'string' ? rawOverride : '';
  if (override) {
    if (!isLocalAbsolutePath(override, platform)) return null;
    return fileExists(override) ? override : null;
  }
  const rawPath = readEnv(env, 'PATH', { caseInsensitive: true });
  const directories = String(rawPath ?? '')
    .split(delimiter)
    .map(segment => normalizePathEntry(segment, platform))
    .filter(directory => isLocalAbsolutePath(directory, platform));
  for (const directory of directories) {
    const found = probeDirectory(directory, { arch, exists: fileExists, read, realpath, pathMod });
    if (found) return found;
  }
  if (isWin) {
    const localAppData = readEnv(env, 'LOCALAPPDATA', { caseInsensitive: true });
    if (typeof localAppData === 'string' && isLocalAbsolutePath(localAppData, 'win32')) {
      for (const candidate of [
        path.win32.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      ]) {
        if (fileExists(candidate)) return candidate;
      }
    }
    const appData = readEnv(env, 'APPDATA', { caseInsensitive: true });
    if (typeof appData === 'string' && isLocalAbsolutePath(appData, 'win32')) {
      const found = probeDirectory(path.win32.join(appData, 'npm'), { arch, exists: fileExists, read, realpath, pathMod });
      if (found) return found;
    }
  }
  return null;
}
