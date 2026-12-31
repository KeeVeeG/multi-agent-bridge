#!/usr/bin/env node
import fs from 'node:fs';
import { isMainModule, normalizeWindowsDevicePath } from '../lib/entry-point.mjs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultStateDir, withStateLock } from '../lib/store.mjs';
import { isDeepStrictEqual } from 'node:util';
import { legacyEnvironmentWarnings } from '../lib/legacy-environment.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { validateSshHostAlias } from '../lib/providers/codex/ssh.mjs';
import { waitForSharingRetry } from '../lib/state-files.mjs';
import { isLocalAbsolutePath, pinnedPowerShellPath, scrubChildEnv } from '../lib/child-env.mjs';
import { resolveCodexExecutable } from '../lib/providers/codex/binary.mjs';
import { codexHome } from '../lib/providers/codex/settings.mjs';
import { readEnv, resolveOpenCodeConfigDir } from '../lib/providers/opencode/binary.mjs';
import { resolveOpenCodeStateDir, validateLoopbackUrl } from '../lib/providers/opencode/service.mjs';
import { PLUGIN_NAME, COMMON_RUNTIME_FILES, NATIVE_RUNTIME_FILES, LOG_CONFIG_PATTERN, checkManifests, compatibilityFiles,
  antigravityPluginFiles, antigravitySidecarConfig, opencodeMcpServerEntry, runtimePackageJson } from './manifests.mjs';

export { PLUGIN_NAME };

// Only installer-authored diagnostics may cross the command-line boundary, including
// nested rollback and cleanup failures. Native errors can contain paths and CLI output.
class InstallerError extends Error {}

function installerMessage(error) {
  if (error instanceof InstallerError) return error.message;
  if (error?.reason === 'state_unavailable') {
    return 'Cannot verify the shared bridge state directory. Stop all bridge apps and installers, back up existing state and reconcile old and current delivery records before selecting MULTI_AGENT_BRIDGE_STATE_DIR in every client. Do not resend messages during recovery.';
  }
  const code = error?.code;
  if (typeof code === 'string' && Object.hasOwn(os.constants.errno, code)) {
    return `File operation failed (${code}). Check the selected clients' configuration directories, permissions and files in use.`;
  }
  return 'The installer could not complete this operation. Check the installation source and the configuration of each selected client.';
}

const CLAUDE_MARKETPLACE = 'multi-agent-local';
const ANTIGRAVITY_SIDECAR_ID = 'multi-agent-bridge-host';
const TOOL_PREFIX = `mcp__plugin_${PLUGIN_NAME}_${PLUGIN_NAME}`;
const LEGACY_RELEASES = [
  {
    plugin: 'codex-claude-desktop-bridge',
    packageName: 'codex-claude-desktop-bridge',
    localMarketplace: 'codex-claude-desktop-local',
    gitMarketplace: 'keeveeg-desktop-bridge',
    repos: ['KeeVeeG/codex-claude-desktop-bridge'],
    retireGitMarketplaceRepos: ['KeeVeeG/codex-claude-desktop-bridge'],
    prefix: 'mcp__plugin_codex-claude-desktop-bridge_codex-claude-desktop-bridge',
  },
  {
    plugin: 'bridge-claude-codex',
    packageName: 'claude-codex-bridge',
    localMarketplace: 'claude-codex-local',
    gitMarketplace: 'keeveeg',
    repos: ['KeeVeeG/claude-codex-bridge', 'KeeVeeG/multi-agent-bridge'],
    retireGitMarketplaceRepos: ['KeeVeeG/claude-codex-bridge'],
    prefix: 'mcp__plugin_bridge-claude-codex_bridge-claude-codex',
  },
];
const LEGACY_SEND_PERMISSIONS = LEGACY_RELEASES.map(entry => `${entry.prefix}__send_to_codex`);
const publicMarkets = new Set(['personal', CLAUDE_MARKETPLACE, ...LEGACY_RELEASES.flatMap(entry => [entry.localMarketplace, entry.gitMarketplace])]);

// Only known bridge selectors may appear in copyable commands. Private marketplace
// names (including extra fields returned by a CLI) stay in the actual invocation.
function publicPluginLabel(id) {
  const [plugin, market] = id.split('@');
  return publicMarkets.has(market) && id === `${plugin}@${market}` ? id : plugin;
}

const primaryStageLabel = `~/plugins/${PLUGIN_NAME}`;
const antigravityStageLabel = `~/.gemini/config/plugins/${PLUGIN_NAME}`;
const openCodeStageLabel = `the ${PLUGIN_NAME} folder in the OpenCode configuration directory`;
const stageAndBackup = (stage, backup) => backup ? `${stage} and its preserved predecessor ${path.basename(backup)}` : stage;

function lockedRuntimeFile(error, destination, files) {
  const relative = typeof error?.lockedPath === 'string' ? path.relative(destination, error.lockedPath).split(path.sep).join('/') : '';
  return files.includes(relative) ? relative : 'a runtime file';
}

function checkInstallerTracing(env = process.env) {
  if (hasUnsafeNodeDebug(process.env) || (env !== process.env && hasUnsafeNodeDebug(env))) {
    throw new InstallerError(`Before running the installer, ${UNSAFE_NODE_DEBUG_ADVICE}`);
  }
}

function checkEnvironment(env) {
  checkInstallerTracing(env);
  const warnings = legacyEnvironmentWarnings(env);
  if (warnings.length) throw new InstallerError(warnings.join('\n'));
}
// Claude scopes plugin MCP tools by plugin name and server name. Marketplace
// names and cache versions are not part of this permission identifier.
export const CLAUDE_SEND_PERMISSION = `${TOOL_PREFIX}__send`;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeFiles = NATIVE_RUNTIME_FILES;
export { runtimeFiles as RUNTIME_FILES };
const antigravityCopiedFiles = COMMON_RUNTIME_FILES.filter(relative => ![
  '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'package.json', 'hooks/hooks.json', 'hooks/receive.js', 'README.md',
  'scripts/install.mjs', 'scripts/install-dsh.mjs', 'scripts/manifests.mjs',
].includes(relative));
const antigravityRuntimeFiles = ['plugin.json', 'mcp_config.json', 'hooks.json', 'config/plugin-source.json', 'config/mcp-source.json', 'package.json', 'README.md', ...antigravityCopiedFiles];
const OPENCODE_SCHEMA = 'https://opencode.ai/config.json';
const opencodeCopiedFiles = COMMON_RUNTIME_FILES.filter(relative => ![
  '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'package.json', 'hooks/hooks.json', 'hooks/receive.js',
  'scripts/install.mjs', 'scripts/install-dsh.mjs', 'scripts/manifests.mjs',
].includes(relative));
const opencodeRuntimeFiles = ['config/plugin-source.json', 'config/mcp-source.json', 'package.json', ...opencodeCopiedFiles];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const realpathCanonical = target => normalizeWindowsDevicePath((fs.realpathSync.native ?? fs.realpathSync)(target));
const jsonText = value => `${JSON.stringify(value, null, 2)}\n`;
const timestamp = () => new Date().toISOString().replace(/[-:.TZ]/g, '');

function readEnvPresence(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return { present: false, value: undefined };
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    const key = Object.keys(env).findLast(candidate => candidate.toUpperCase() === upper);
    if (key === undefined || env[key] === undefined) return { present: false, value: undefined };
    return { present: true, value: env[key] };
  }
  if (!Object.hasOwn(env, name) || env[name] === undefined) return { present: false, value: undefined };
  return { present: true, value: env[name] };
}

function readValidatedPathEnv(env, key) {
  const raw = readEnv(env, key, process.platform);
  if (/[\r\n\0]/.test(raw)) {
    throw new InstallerError(`Invalid ${key}: must be a local path without control characters.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[\\/]{2}/.test(trimmed) || (process.platform === 'win32' && /^\\\\/.test(path.resolve(trimmed))) || trimmed.includes('${')) {
    throw new InstallerError(`Invalid ${key}: must be a local path without UNC prefixes or template expansions.`);
  }
  return trimmed;
}

function claudeConfigDir(homeDir, env = process.env) {
  const configured = readValidatedPathEnv(env, 'CLAUDE_CONFIG_DIR');
  return path.resolve(configured || path.join(homeDir, '.claude'));
}

function installerCodexHome({ homeDir, env = process.env }) {
  const configured = readValidatedPathEnv(env, 'CODEX_HOME');
  return codexHome({ env: configured ? { CODEX_HOME: configured } : {}, homeDir });
}

function restrictCopiedFile(target, sourceStat) {
  if (process.platform === 'win32') return;
  const stat = sourceStat ?? fs.lstatSync(target);
  fs.chmodSync(target, (stat.mode & 0o100) ? 0o700 : 0o600);
}

function tightenPosixFile(filePath) {
  if (process.platform === 'win32') return;
  const existing = fs.lstatSync(filePath, { bigint: true });
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw new InstallerError('Refusing to replace symbolic link or non-regular file.');
  }
  if ((existing.mode & 0o077n) === 0n) return;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const linked = fs.lstatSync(filePath, { bigint: true });
    if (!opened.isFile() || !linked.isFile() || linked.isSymbolicLink() ||
        opened.dev !== existing.dev || opened.ino !== existing.ino ||
        opened.dev !== linked.dev || opened.ino !== linked.ino) {
      throw new InstallerError('Refusing to replace symbolic link or non-regular file.');
    }
    if ((opened.mode & 0o077n) !== 0n) {
      fs.fchmodSync(fd, (opened.mode & 0o100n) !== 0n ? 0o700 : 0o600);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function tightenPosixDirectory(dirPath) {
  if (process.platform === 'win32') return;
  const existing = fs.lstatSync(dirPath, { bigint: true });
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new InstallerError('Refusing to traverse symbolic link or non-directory.');
  }
  if ((existing.mode & 0o077n) === 0n) return;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(dirPath, flags);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const linked = fs.lstatSync(dirPath, { bigint: true });
    if (!opened.isDirectory() || !linked.isDirectory() || linked.isSymbolicLink() ||
        opened.dev !== existing.dev || opened.ino !== existing.ino ||
        opened.dev !== linked.dev || opened.ino !== linked.ino) {
      throw new InstallerError('Refusing to traverse symbolic link or non-directory.');
    }
    if ((opened.mode & 0o077n) !== 0n) {
      fs.fchmodSync(fd, 0o700);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function copyPrivateFile(source, target, sourceStat) {
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  restrictCopiedFile(target, sourceStat);
}

function writePrivateFile(target, data, options) {
  if (process.platform === 'win32') {
    if (options === undefined) fs.writeFileSync(target, data);
    else fs.writeFileSync(target, data, options);
  } else {
    fs.writeFileSync(target, data, { ...options, mode: 0o600 });
    fs.chmodSync(target, 0o600);
  }
}

export function antigravityOverviewReadme(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('img.shields.io') || line.includes('actions/workflows/test.yml/badge.svg')) {
      if ((kept.length === 0 || kept[kept.length - 1] === '') && lines[i + 1] === '') i++;
      continue;
    }
    kept.push(line);
  }
  return kept.join(eol);
}

// Windows scanners, AV, and active host watchers can hold handles to plugin files or
// directories. Keep atomic directory moves as the fast path, retrying transient sharing
// errors, and provide a transactional in-place file replacement fallback on Windows.
const SHARING_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sharingRetrySleep = new Int32Array(new SharedArrayBuffer(4));

function isSharingLockError(error, enabled = process.platform === 'win32') {
  return Boolean(enabled) && SHARING_ERROR_CODES.has(error?.code);
}

function resolveLiveUpgradeOptions(options = {}) {
  const enabled = options?.enabled ?? (process.platform === 'win32');
  const dirTimeoutMs = Number.isFinite(options?.dirTimeoutMs) && options.dirTimeoutMs >= 0 ? options.dirTimeoutMs : 1200;
  const fileTimeoutMs = Number.isFinite(options?.fileTimeoutMs) && options.fileTimeoutMs >= 0 ? options.fileTimeoutMs : 3000;
  return { enabled: Boolean(enabled), dirTimeoutMs, fileTimeoutMs };
}

function retryOnSharingError(operation, { timeoutMs = 5000, enabled = process.platform === 'win32', checkParent, retryOnNotEmpty = false } = {}) {
  const until = performance.now() + timeoutMs;
  for (;;) {
    try { checkParent?.(); return operation(); }
    catch (error) {
      const sharing = isSharingLockError(error, enabled);
      const retryable = sharing || (Boolean(enabled) && Boolean(retryOnNotEmpty) && error?.code === 'ENOTEMPTY');
      if (!retryable) throw error;
      if (process.platform === 'win32' && sharing) {
        if (!waitForSharingRetry(error, until)) throw error;
      } else {
        const remaining = until - performance.now();
        if (remaining <= 0) throw error;
        Atomics.wait(sharingRetrySleep, 0, 0, Math.min(25, remaining));
      }
    }
  }
}

function rmdirWithDeletePendingRetry(dirPath, allowedChildNames, retryOptions, { beforeRemove } = {}) {
  const enabled = retryOptions?.enabled ?? (process.platform === 'win32');
  const until = performance.now() + (retryOptions?.timeoutMs ?? 5000);
  const allowedFolded = new Set(allowedChildNames ? [...allowedChildNames].map(fold) : []);
  for (;;) {
    try {
      retryOptions?.checkParent?.();
      if (beforeRemove) {
        if (beforeRemove() === false) return;
      } else {
        refuseLink(dirPath);
      }
      try { fs.rmdirSync(dirPath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return;
    } catch (error) {
      const sharing = isSharingLockError(error, enabled);
      let retryable = sharing;
      if (!retryable && enabled && error?.code === 'ENOTEMPTY') {
        let remainingEntries;
        try {
          retryOptions?.checkParent?.();
          if (beforeRemove) {
            if (beforeRemove() === false) return;
          } else {
            refuseLink(dirPath);
          }
          remainingEntries = fs.readdirSync(dirPath);
        } catch (readErr) {
          if (readErr instanceof InstallerError) throw readErr;
          if (readErr.code === 'ENOENT') return;
          if (isSharingLockError(readErr, enabled)) remainingEntries = [];
          else throw error;
        }
        if (remainingEntries.length === 0 || remainingEntries.every(name => allowedFolded.has(fold(name)))) {
          retryable = true;
        }
      }
      if (!retryable) throw error;
      if (process.platform === 'win32' && sharing) {
        if (!waitForSharingRetry(error, until)) throw error;
      } else {
        const remaining = until - performance.now();
        if (remaining <= 0) throw error;
        Atomics.wait(sharingRetrySleep, 0, 0, Math.min(25, remaining));
      }
    }
  }
}

function collectDirChildren(relPaths) {
  const byDir = new Map();
  const add = (dirRel, childName) => {
    const key = dirRel === '.' ? '' : fold(dirRel);
    let set = byDir.get(key);
    if (!set) { set = new Set(); byDir.set(key, set); }
    set.add(fold(childName));
  };
  for (const rel of relPaths) {
    for (let cur = rel; cur && cur !== '.'; cur = path.posix.dirname(cur)) {
      add(path.posix.dirname(cur), path.posix.basename(cur));
    }
  }
  return byDir;
}

function renameDirectoryWithRetry(source, destination, options) {
  retryOnSharingError(() => {
    refuseLink(source);
    refuseLink(destination);
    fs.renameSync(source, destination);
  }, options);
}

// Verify the full tree once before starting deletion, then delete files individually
// (re-verifying each file's bytes on every sharing retry), remove verified subdirectories
// bottom-up without tolerating non-empty dirs, and rmdirSync the root (retrying Windows
// delete-pending ENOTEMPTY only for expected child names, failing closed on any unexpected entry).
function removeVerifiedTree(dir, expectedTree, retryOptions, onChanged) {
  const mapChanged = error => (onChanged && error instanceof InstallerError && error.message === stageChanged().message ? onChanged() : error);
  const allowedChildrenByDir = collectDirChildren([...expectedTree.files.keys(), ...expectedTree.dirs]);
  const { regular, triggers } = partitionSyncFiles(expectedTree.files.keys());
  const nonMarkerTriggers = triggers.filter(rel => rel !== stageMarker).reverse();
  const markerFiles = triggers.filter(rel => rel === stageMarker);
  for (const rel of [...nonMarkerTriggers, ...regular, ...markerFiles]) {
    try {
      unlinkStageFile(dir, rel, expectedTree, retryOptions);
    } catch (error) {
      throw mapChanged(error);
    }
  }
  removeObsoleteDirs(dir, [...expectedTree.dirs], retryOptions, { tolerateLockedEmpty: false, allowedChildrenByDir });
  try {
    rmdirWithDeletePendingRetry(dir, allowedChildrenByDir.get(''), retryOptions);
  } catch (error) {
    throw attachLockedPath(error, dir);
  }
}

// A sharing delay gives another writer time to edit the stage. An open handle can
// also change it after the rename, while we restore the previous installation.
function rollbackStageChecks({ destination, temporary, label, checkParent, unchangedStage, expectedFiles, fileRetryOptions }) {
  return {
    checkInstalled() {
      checkParent();
      if (!unchangedStage(destination)) throw new InstallerError(`The installed ${label} changed. Rollback left it in place.`);
    },
    removeMoved() {
      const movedChanged = () => new InstallerError(`The moved ${label} changed during rollback. Inspect the preserved files in ${path.basename(temporary)}.`);
      checkParent();
      if (!unchangedStage(temporary)) throw movedChanged();
      const actual = collectRegularTree(temporary);
      if (expectedFiles) {
        if (actual.files.size !== expectedFiles.size) throw movedChanged();
        for (const [rel, bytes] of expectedFiles) {
          if (!actual.files.has(rel)) throw movedChanged();
          try { checkStageFile(temporary, rel, bytes); }
          catch { throw movedChanged(); }
        }
      }
      const expected = expectedFiles
        ? { files: new Map(expectedFiles), dirs: new Set(actual.dirs) }
        : readStageTree(temporary);
      removeVerifiedTree(temporary, expected, { ...fileRetryOptions, checkParent }, movedChanged);
    },
  };
}

function attachLockedPath(error, targetPath) {
  if (error && typeof error === 'object' && !error.lockedPath) {
    try { error.lockedPath = targetPath; } catch {}
  }
  return error;
}

function collectRegularTree(rootDir) {
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new InstallerError('Refusing to process symbolic link or non-directory.');
  }
  const files = new Map();
  const dirs = new Set();
  const walk = (dir, prefix) => {
    const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new InstallerError('Refusing to traverse symbolic link.');
      if (stat.isDirectory()) {
        dirs.add(rel);
        walk(fullPath, rel);
      } else if (stat.isFile()) {
        files.set(rel, { fullPath, size: stat.size });
      } else {
        throw new InstallerError('Refusing to process non-regular entry.');
      }
    }
  };
  walk(rootDir, '');
  return { files, dirs };
}

const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
const fold = rel => (caseInsensitiveFs ? rel.toLowerCase() : rel);

function snapshotDirectory(sourceDir, backupDir, retryOptions) {
  retryOptions?.checkParent?.();
  refuseLink(sourceDir);
  refuseLink(backupDir);
  let created = false;
  const copySnapshotFile = (srcFile, dstFile, rel) => {
    let copyAttempted = false;
    retryOnSharingError(() => {
      verifyAncestorsNoLinks(sourceDir, rel);
      verifyAncestorsNoLinks(backupDir, rel);
      refuseLink(dstFile);
      const currentStat = fs.lstatSync(srcFile);
      if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
        throw new InstallerError('Refusing to copy symbolic link or non-regular entry during backup snapshot.');
      }
      if (copyAttempted) {
        try { fs.unlinkSync(dstFile); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      copyAttempted = true;
      copyPrivateFile(srcFile, dstFile, currentStat);
    }, retryOptions);
  };
  try {
    fs.mkdirSync(backupDir, { mode: 0o700 });
    created = true;
    retryOptions?.checkParent?.();
    refuseLink(backupDir);
    restrictDirectory(backupDir);
    const rootStat = retryOnSharingError(() => fs.lstatSync(sourceDir), retryOptions);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new InstallerError('Refusing to back up symbolic link or non-directory.');
    }
    let hasRootStageMarker = false;
    const copyWalk = (srcDir, dstDir, relPrefix = '') => {
      const names = retryOnSharingError(() => {
        verifyAncestorsNoLinks(sourceDir, relPrefix ? `${relPrefix}/_` : '');
        return fs.readdirSync(srcDir);
      }, retryOptions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names) {
        if (!relPrefix && name === stageMarker) {
          hasRootStageMarker = true;
          continue;
        }
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const srcEntry = path.join(srcDir, name);
        const dstEntry = path.join(dstDir, name);
        const stat = retryOnSharingError(() => {
          verifyAncestorsNoLinks(sourceDir, rel);
          return fs.lstatSync(srcEntry);
        }, retryOptions);
        if (stat.isSymbolicLink()) throw new InstallerError('Refusing to copy symbolic link during backup snapshot.');
        if (stat.isDirectory()) {
          retryOnSharingError(() => {
            verifyAncestorsNoLinks(backupDir, rel);
            refuseLink(dstEntry);
            try { fs.mkdirSync(dstEntry, { mode: 0o700 }); }
            catch (e) { if (e.code !== 'EEXIST') throw e; }
          }, retryOptions);
          copyWalk(srcEntry, dstEntry, rel);
        } else if (stat.isFile()) {
          copySnapshotFile(srcEntry, dstEntry, rel);
        } else {
          throw new InstallerError('Refusing to copy non-regular entry during backup snapshot.');
        }
      }
    };
    copyWalk(sourceDir, backupDir, '');
    // Copy top-level .bridge-installed strictly last so a mid-snapshot crash never leaves a
    // truncated backup that could pass stage marker checks.
    if (hasRootStageMarker) {
      const srcMarker = path.join(sourceDir, stageMarker);
      const dstMarker = path.join(backupDir, stageMarker);
      copySnapshotFile(srcMarker, dstMarker, stageMarker);
    }
  } catch (error) {
    if (created) {
      try {
        if (contained(path.dirname(backupDir), backupDir) && namedBackup(path.basename(backupDir))) {
          retryOnSharingError(() => {
            refuseLink(backupDir);
            fs.rmSync(backupDir, { recursive: true, force: true });
          }, { ...retryOptions, retryOnNotEmpty: true });
        }
      } catch { /* best-effort cleanup of failed snapshot */ }
    }
    throw error;
  }
}

export function regularFilesEqual(leftPath, rightPath) {
  const leftStat = fs.lstatSync(leftPath);
  if (leftStat.isSymbolicLink() || !leftStat.isFile()) {
    throw new InstallerError('Refusing to process symbolic link or non-regular file.');
  }
  let rightStat;
  try {
    rightStat = fs.lstatSync(rightPath);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (rightStat.isSymbolicLink() || !rightStat.isFile()) {
    throw new InstallerError('Refusing to replace symbolic link or non-regular file.');
  }
  if (leftStat.size !== rightStat.size) return false;
  try {
    return fs.readFileSync(leftPath).equals(fs.readFileSync(rightPath));
  } catch (error) {
    if (error.code === 'ENOENT' && !fs.existsSync(rightPath)) return false;
    throw error;
  }
}

function verifyAncestorsNoLinks(baseDir, relPath, { allowMissing = false } = {}) {
  refuseLink(baseDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(baseDir);
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return false;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new InstallerError('Refusing to traverse symbolic link or non-directory.');
  }
  const normalized = String(relPath ?? '').replace(/\\/g, '/');
  if (!normalized || normalized === '.') return true;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) {
    throw new InstallerError('Invalid relative target path.');
  }
  let current = baseDir;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    if (!contained(baseDir, current)) throw new InstallerError('Invalid target ancestor path.');
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') return false;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new InstallerError('Refusing to traverse symbolic link.');
    if (!stat.isDirectory()) throw new InstallerError('Expected a directory in the staging tree.');
  }
  return true;
}

function ensureDirectoryNoLinks(baseDir, relativeDir, createdDirs) {
  refuseLink(baseDir);
  const rootStat = fs.lstatSync(baseDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new InstallerError('Refusing to traverse symbolic link or non-directory.');
  }
  if (!relativeDir || relativeDir === '.') return;
  let current = baseDir;
  for (const part of relativeDir.split('/')) {
    current = path.join(current, part);
    if (!contained(baseDir, current)) throw new InstallerError('Invalid target directory path.');
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new InstallerError('Refusing to traverse symbolic link.');
      if (!stat.isDirectory()) throw new InstallerError('Expected a directory in the staging tree.');
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) tightenPosixDirectory(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      createdDirs?.add(path.relative(baseDir, current).split(path.sep).join('/'));
    }
  }
}

function stageChanged() {
  return new InstallerError('The stage changed during the update. Concurrent changes were left in place.');
}

// Undefined means the file must still be absent. Recheck inside every sharing retry.
function checkStageFile(baseDir, rel, expected) {
  const file = path.join(baseDir, rel);
  if (!contained(baseDir, file)) throw new InstallerError('Invalid target file path.');
  verifyAncestorsNoLinks(baseDir, rel);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new InstallerError('Refusing to replace symbolic link or non-regular file.');
  }
  if (expected === undefined ? stat : !stat || stat.size !== expected.length || !fs.readFileSync(file).equals(expected)) {
    throw stageChanged();
  }
}

function verifyStageFiles(directory, expected) {
  const actual = collectRegularTree(directory);
  if (actual.files.size !== expected.files.size) throw stageChanged();
  for (const [rel, bytes] of expected.files) {
    if (!actual.files.has(rel)) throw stageChanged();
    checkStageFile(directory, rel, bytes);
  }
  return actual;
}

function unlinkStageFile(destination, rel, destTree, retryOptions) {
  const target = path.join(destination, rel);
  const expected = destTree.files.get(rel);
  if (!expected) throw stageChanged();
  try {
    retryOnSharingError(() => {
      checkStageFile(destination, rel, expected);
      fs.unlinkSync(target);
    }, retryOptions);
    destTree.files.delete(rel);
  } catch (error) {
    throw attachLockedPath(error, target);
  }
}

function directoryHasOnlyEmptySubdirs(dirPath) {
  let rootStat;
  try { rootStat = fs.lstatSync(dirPath); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  let names;
  try { names = fs.readdirSync(dirPath); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  for (const name of names) {
    if (fold(name) === '.git') return false;
    const child = path.join(dirPath, name);
    let stat;
    try { stat = fs.lstatSync(child); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    if (!directoryHasOnlyEmptySubdirs(child)) return false;
  }
  return true;
}

function isVacantDirectory(dirPath) {
  let stat;
  try { stat = fs.lstatSync(dirPath); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  return directoryHasOnlyEmptySubdirs(dirPath);
}

function removeVacantDirectory(destination, retryOptions) {
  retryOptions?.checkParent?.();
  refuseLink(destination);
  const tree = collectRegularTree(destination);
  if (tree.files.size > 0 || !directoryHasOnlyEmptySubdirs(destination)) {
    return { removed: false, changed: true, error: null };
  }
  const dirRetry = { ...retryOptions, timeoutMs: Math.min(retryOptions?.timeoutMs ?? 1200, 300) };
  const allowedChildrenByDir = collectDirChildren(tree.dirs);
  try {
    if (tree.dirs.size > 0) {
      removeObsoleteDirs(destination, [...tree.dirs], dirRetry, { tolerateLockedEmpty: false, allowedChildrenByDir });
    }
    rmdirWithDeletePendingRetry(destination, allowedChildrenByDir.get(''), dirRetry);
    return { removed: !fs.existsSync(destination), changed: false, error: null };
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) {
      retryOptions?.checkParent?.();
      if (isVacantDirectory(destination)) {
        return { removed: false, changed: false, error };
      }
    }
    throw error;
  }
}

function removeObsoleteDirs(baseDir, obsoleteDirs, retryOptions, { tolerateLockedEmpty = true, allowedChildrenByDir = null } = {}) {
  const ordered = [...obsoleteDirs].sort((a, b) => {
    const depthDiff = b.split('/').length - a.split('/').length;
    if (depthDiff !== 0) return depthDiff;
    return a < b ? 1 : a > b ? -1 : 0;
  });
  const dirRetry = tolerateLockedEmpty ? { ...retryOptions, timeoutMs: Math.min(retryOptions.timeoutMs ?? 3000, 300) } : retryOptions;
  for (const rel of ordered) {
    const full = path.join(baseDir, rel);
    if (!contained(baseDir, full)) throw new InstallerError('Invalid obsolete directory path.');
    const beforeRemove = () => {
      if (!verifyAncestorsNoLinks(baseDir, rel, { allowMissing: true })) return false;
      let stat;
      try { stat = fs.lstatSync(full); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new InstallerError('Refusing to remove symbolic link or non-directory.');
      }
      return true;
    };
    try {
      rmdirWithDeletePendingRetry(full, allowedChildrenByDir?.get(fold(rel)), dirRetry, { beforeRemove });
    } catch (error) {
      if (tolerateLockedEmpty && ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) {
        retryOptions?.checkParent?.();
        if (!verifyAncestorsNoLinks(baseDir, rel, { allowMissing: true })) continue;
        refuseLink(full);
        if (directoryHasOnlyEmptySubdirs(full)) continue;
      }
      throw attachLockedPath(error, full);
    }
  }
}

const IN_PLACE_LAST_FILES = new Map([
  ['config/plugin-source.json', 1],
  ['config/mcp-source.json', 2],
  ['hooks.json', 3],
  ['mcp_config.json', 4],
  ['plugin.json', 5],
  ['package.json', 6],
  ['.bridge-installed', 7],
]);

function partitionSyncFiles(relPaths) {
  const regular = [];
  const triggers = [];
  for (const rel of relPaths) {
    if (IN_PLACE_LAST_FILES.has(rel)) triggers.push(rel);
    else regular.push(rel);
  }
  regular.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  triggers.sort((a, b) => IN_PLACE_LAST_FILES.get(a) - IN_PLACE_LAST_FILES.get(b));
  return { regular, triggers };
}

function resolvePathTypeCollisions(srcTree, destTree, destination, retryOptions) {
  const srcFoldedDirs = new Set([...srcTree.dirs].map(fold));
  const srcFoldedFiles = new Set([...srcTree.files.keys()].map(fold));
  // Unlink stale regular files that collide with incoming directories.
  for (const rel of [...destTree.files.keys()]) {
    if (!srcFoldedDirs.has(fold(rel))) continue;
    unlinkStageFile(destination, rel, destTree, retryOptions);
  }
  // Remove obsolete directories that collide with incoming regular files.
  const collidingDirs = [...destTree.dirs].filter(dir => srcFoldedFiles.has(fold(dir)));
  for (const dirRel of collidingDirs) {
    if (!destTree.dirs.has(dirRel)) continue;
    const foldedDir = fold(dirRel);
    const foldedPrefix = `${foldedDir}/`;
    const removedPaths = [];
    for (const fileRel of [...destTree.files.keys()]) {
      if (!fold(fileRel).startsWith(foldedPrefix)) continue;
      unlinkStageFile(destination, fileRel, destTree, retryOptions);
      removedPaths.push(fileRel);
    }
    const subDirs = [...destTree.dirs].filter(candidate => fold(candidate) === foldedDir || fold(candidate).startsWith(foldedPrefix));
    const allowedChildrenByDir = collectDirChildren([...removedPaths, ...subDirs]);
    removeObsoleteDirs(destination, subDirs, retryOptions, { tolerateLockedEmpty: false, allowedChildrenByDir });
    for (const removed of subDirs) destTree.dirs.delete(removed);
  }
}

function unlinkCaseChangedFiles(targetFilesByFolded, destTree, destination, retryOptions) {
  if (!caseInsensitiveFs) return;
  for (const destRel of [...destTree.files.keys()]) {
    const targetRel = targetFilesByFolded.get(fold(destRel));
    if (!targetRel || targetRel === destRel) continue;
    unlinkStageFile(destination, destRel, destTree, retryOptions);
  }
}

function renameCaseChangedDirs(targetTree, destTree, destination, retryOptions) {
  if (!caseInsensitiveFs) return;
  const destDirsByFolded = new Map();
  for (const dir of destTree.dirs) destDirsByFolded.set(fold(dir), dir);
  const orderedTargets = [...targetTree.dirs].sort((a, b) => a.split('/').length - b.split('/').length);
  for (const targetDir of orderedTargets) {
    const destDir = destDirsByFolded.get(fold(targetDir));
    if (!destDir || destDir === targetDir) continue;
    const targetBase = path.posix.basename(targetDir);
    const destBase = path.posix.basename(destDir);
    if (destBase === targetBase) continue;
    const parentRel = path.posix.dirname(targetDir);
    const currentRel = parentRel === '.' ? destBase : `${parentRel}/${destBase}`;
    const currentPath = path.join(destination, currentRel);
    const targetPath = path.join(destination, targetDir);
    try {
      retryOnSharingError(() => {
        verifyAncestorsNoLinks(destination, currentRel);
        if (!contained(destination, currentPath) || !contained(destination, targetPath)) {
          throw new InstallerError('Invalid directory rename path.');
        }
        const stat = fs.lstatSync(currentPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new InstallerError('Refusing to rename symbolic link or non-directory.');
        }
        fs.renameSync(currentPath, targetPath);
      }, retryOptions);
      const currentPrefix = `${currentRel}/`;
      for (const rel of [...destTree.files.keys()]) {
        if (rel === currentRel || rel.startsWith(currentPrefix)) {
          const entry = destTree.files.get(rel);
          const nextRel = rel === currentRel ? targetDir : `${targetDir}/${rel.slice(currentPrefix.length)}`;
          destTree.files.delete(rel);
          destTree.files.set(nextRel, entry);
        }
      }
      for (const dir of [...destTree.dirs]) {
        if (dir === currentRel || dir.startsWith(currentPrefix)) {
          const nextDir = dir === currentRel ? targetDir : `${targetDir}/${dir.slice(currentPrefix.length)}`;
          destTree.dirs.delete(dir);
          destTree.dirs.add(nextDir);
          destDirsByFolded.set(fold(nextDir), nextDir);
        }
      }
    } catch (error) {
      throw attachLockedPath(error, currentPath);
    }
  }
}

// Only the approved trees supply paths. The working tree advances after each
// successful operation so a partial publish can be undone without claiming new files.
function syncStageInPlace({ sourceDir, srcTree, destination, destTree, retryOptions, scratchDir }) {
  retryOptions.checkParent();
  resolvePathTypeCollisions(srcTree, destTree, destination, retryOptions);
  const srcFilesByFolded = new Map();
  for (const rel of srcTree.files.keys()) srcFilesByFolded.set(fold(rel), rel);
  const srcDirsByFolded = new Map();
  for (const dir of srcTree.dirs) srcDirsByFolded.set(fold(dir), dir);
  unlinkCaseChangedFiles(srcFilesByFolded, destTree, destination, retryOptions);
  renameCaseChangedDirs(srcTree, destTree, destination, retryOptions);
  if (process.platform !== 'win32') {
    try {
      retryOptions.checkParent();
      tightenPosixDirectory(destination);
    } catch (error) {
      throw attachLockedPath(error, destination);
    }
    const orderedSrcDirs = [...srcTree.dirs].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
    for (const dir of orderedSrcDirs) {
      const dirPath = path.join(destination, dir);
      if (!contained(destination, dirPath)) throw new InstallerError('Invalid target directory path.');
      try {
        retryOptions.checkParent();
        if (!verifyAncestorsNoLinks(destination, dir, { allowMissing: true })) continue;
        if (fs.lstatSync(dirPath, { throwIfNoEntry: false })) tightenPosixDirectory(dirPath);
      } catch (error) {
        throw attachLockedPath(error, dirPath);
      }
    }
  }
  const { regular, triggers } = partitionSyncFiles(srcTree.files.keys());

  const moveStagedFile = rel => {
    const bytes = srcTree.files.get(rel);
    const previous = destTree.files.get(rel);
    const destPath = path.join(destination, rel);
    if (previous?.equals(bytes)) {
      if (process.platform !== 'win32') {
        try {
          retryOptions.checkParent();
          checkStageFile(destination, rel, previous);
          tightenPosixFile(destPath);
        } catch (error) {
          throw attachLockedPath(error, destPath);
        }
      }
      return;
    }
    const from = path.join(scratchDir ?? sourceDir, rel);
    try {
      const relDir = path.posix.dirname(rel);
      retryOnSharingError(() => ensureDirectoryNoLinks(destination, relDir, destTree.dirs), retryOptions);
      if (scratchDir) {
        let copyAttempted = false;
        retryOnSharingError(() => {
          ensureDirectoryNoLinks(scratchDir, relDir);
          checkStageFile(sourceDir, rel, bytes);
          if (copyAttempted) {
            refuseLink(from);
            try { fs.unlinkSync(from); }
            catch (e) { if (e.code !== 'ENOENT') throw e; }
          }
          copyAttempted = true;
          copyPrivateFile(path.join(sourceDir, rel), from);
        }, retryOptions);
      }
      retryOnSharingError(() => {
        checkStageFile(scratchDir ?? sourceDir, rel, bytes);
        checkStageFile(destination, rel, previous);
        fs.renameSync(from, destPath);
      }, retryOptions);
      destTree.files.set(rel, bytes);
    } catch (error) {
      throw attachLockedPath(error, destPath);
    }
  };

  for (const rel of regular) moveStagedFile(rel);
  const staleFiles = [...destTree.files.keys()].filter(rel => !srcFilesByFolded.has(fold(rel))).sort();
  for (const rel of staleFiles) unlinkStageFile(destination, rel, destTree, retryOptions);
  for (const rel of triggers) moveStagedFile(rel);

  const obsoleteDirs = [...destTree.dirs].filter(dir => !srcDirsByFolded.has(fold(dir)));
  const allowedChildrenByDir = collectDirChildren([...staleFiles, ...obsoleteDirs]);
  removeObsoleteDirs(destination, obsoleteDirs, retryOptions, { tolerateLockedEmpty: true, allowedChildrenByDir });
  for (const dir of obsoleteDirs) {
    if (!fs.existsSync(path.join(destination, dir))) destTree.dirs.delete(dir);
  }
  retryOnSharingError(() => verifyStageFiles(destination, srcTree), retryOptions);
}

function removeStageInPlace(destination, destTree, retryOptions) {
  const allowedChildrenByDir = collectDirChildren([...destTree.files.keys(), ...destTree.dirs]);
  const { regular, triggers } = partitionSyncFiles(destTree.files.keys());
  const nonMarkerTriggers = triggers.filter(rel => rel !== stageMarker).reverse();
  const markerFiles = triggers.filter(rel => rel === stageMarker);
  for (const rel of [...nonMarkerTriggers, ...regular, ...markerFiles]) {
    unlinkStageFile(destination, rel, destTree, retryOptions);
  }
  removeObsoleteDirs(destination, [...destTree.dirs], retryOptions, { tolerateLockedEmpty: true, allowedChildrenByDir });
  const dirRetry = { ...retryOptions, timeoutMs: Math.min(retryOptions.timeoutMs ?? 3000, 300) };
  try {
    rmdirWithDeletePendingRetry(destination, allowedChildrenByDir.get(''), dirRetry);
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) {
      retryOptions?.checkParent?.();
      refuseLink(destination);
      if (directoryHasOnlyEmptySubdirs(destination)) return;
    }
    throw attachLockedPath(error, destination);
  }
}

function removeTemporaryStage(temporary, retryOptions) {
  retryOptions?.checkParent?.();
  refuseLink(temporary);
  if (!path.basename(temporary).startsWith(`.${PLUGIN_NAME}.stage-`) ||
      !contained(realpathCanonical(path.dirname(temporary)), realpathCanonical(temporary))) {
    throw new InstallerError('Refusing cleanup outside the staging directory.');
  }
  retryOnSharingError(() => {
    refuseLink(temporary);
    fs.rmSync(temporary, { recursive: true, force: true });
  }, { ...retryOptions, retryOnNotEmpty: true });
}

function readStageTree(directory, allowedFiles) {
  const tree = collectRegularTree(directory);
  if (allowedFiles && (allowedFiles.length !== tree.files.size || allowedFiles.some(rel => !tree.files.has(rel)))) {
    throw stageChanged();
  }
  for (const [rel, { fullPath }] of tree.files) tree.files.set(rel, fs.readFileSync(fullPath));
  return tree;
}

function copyStageTree(tree) {
  return { files: new Map(tree.files), dirs: new Set(tree.dirs) };
}

// A remaining stage and backup with the same stamp signal an interrupted upgrade.
// Finish cleanup inside the rollback boundary, before publishing config or returning to the caller.
function inPlacePublisher(sourceDir, destination, fileRetryOptions, checkParent) {
  let staged, previous, current, publishAttempted = false, started = false;
  const retryOptions = { ...fileRetryOptions, checkParent() {
    checkParent();
    refuseLink(sourceDir);
  } };
  let cleanupAttempted = false;
  const cleanup = () => {
    if (cleanupAttempted || !fs.existsSync(sourceDir)) return;
    removeTemporaryStage(sourceDir, { ...fileRetryOptions, checkParent });
    cleanupAttempted = true;
  };
  return {
    capture(runtimeFiles, stageKind) {
      const allFiles = [...runtimeFiles, stageMarker];
      staged = readStageTree(sourceDir, allFiles);
      const matches = (candidate, names, allowEmptySubdirs) => {
        if (!stageKind(candidate, { allowEmptySubdirs })) return false;
        try {
          if (collectRegularTree(candidate).files.size !== allFiles.length) return false;
          for (const rel of names) checkStageFile(candidate, rel, staged.files.get(rel));
          return true;
        } catch { return false; }
      };
      return {
        unchangedStage: candidate => matches(candidate, allFiles, true),
        matchesRuntimeFiles: candidate => matches(candidate, runtimeFiles, false),
        expectedFiles: new Map(staged.files),
      };
    },
    publish(backupDirectory) {
      publishAttempted = true;
      started = false;
      if (backupDirectory) {
        previous = retryOnSharingError(() => readStageTree(backupDirectory), retryOptions);
        current = copyStageTree(previous);
      } else {
        const existing = retryOnSharingError(() => collectRegularTree(destination), retryOptions);
        if (existing.files.size > 0 || [...existing.dirs].some(dir => dir.split('/').some(part => fold(part) === '.git'))) {
          throw stageChanged();
        }
        current = { files: new Map(), dirs: new Set(existing.dirs) };
      }
      started = true;
      syncStageInPlace({ sourceDir, srcTree: staged, destination, destTree: current, retryOptions });
      cleanup();
    },
    restore(backupDirectory) {
      retryOptions.checkParent();
      if (previous) retryOnSharingError(() => verifyStageFiles(backupDirectory, previous), retryOptions);
      else previous = retryOnSharingError(() => readStageTree(backupDirectory), retryOptions);
      if (publishAttempted && !started) {
        retryOnSharingError(() => verifyStageFiles(destination, previous), retryOptions);
        return;
      }
      const scratchDir = path.join(sourceDir, `.restore-${randomUUID()}`);
      retryOnSharingError(() => {
        refuseLink(sourceDir);
        const sourceStat = fs.lstatSync(sourceDir, { throwIfNoEntry: false });
        if (!sourceStat) {
          fs.mkdirSync(sourceDir, { mode: 0o700 });
          retryOptions.checkParent();
          restrictDirectory(sourceDir);
        } else if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
          throw new InstallerError('Refusing to traverse symbolic link or non-directory.');
        }
        refuseLink(scratchDir);
        fs.mkdirSync(scratchDir, { mode: 0o700 });
      }, retryOptions);
      try {
        syncStageInPlace({
          sourceDir: backupDirectory, srcTree: previous, destination,
          destTree: current ?? copyStageTree(staged), scratchDir, retryOptions,
        });
      } finally {
        if (fs.existsSync(scratchDir)) {
          try {
            retryOnSharingError(() => {
              refuseLink(scratchDir);
              fs.rmSync(scratchDir, { recursive: true, force: true });
            }, { ...retryOptions, retryOnNotEmpty: true });
          } catch { /* best-effort: do not mask restore outcome */ }
        }
      }
    },
    remove() {
      if (publishAttempted && !started) return;
      removeStageInPlace(destination, current ?? copyStageTree(staged), retryOptions);
    },
    discardRestoredBackup(directory) {
      retryOptions.checkParent();
      refuseLink(directory);
      const actual = retryOnSharingError(() => verifyStageFiles(directory, previous), retryOptions);
      removeVerifiedTree(directory, { files: new Map(previous.files), dirs: new Set(actual.dirs) }, retryOptions);
    },
    hasStarted() {
      return started;
    },
    cleanup,
  };
}

function readRawIfPresent(filename) {
  try { return fs.readFileSync(filename, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// V8 syntax errors can quote the offending input, including credentials from a client config or CLI.
function parseInstallerJson(raw, label) {
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw new InstallerError(`Cannot read valid JSON from ${label}.`); }
}

function readJson(filename) {
  return parseInstallerJson(fs.readFileSync(filename, 'utf8'), path.basename(filename));
}

function optionalJson(filename) {
  try { return readJson(filename); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function contained(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Recognize installer output before moving it. A name, a plugin manifest, or a backup suffix is not ownership.
const stageMarker = '.bridge-installed';
const markerText = 'multi-agent-bridge installer v2\n';
const stageStamp = /^\d+\.\d+\.\d+\+codex\.\d{17}$/;
const backupSuffix = /^\d{17}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function namedBackup(name) {
  const prefix = `.${PLUGIN_NAME}.backup-`;
  return name.startsWith(prefix) && backupSuffix.test(name.slice(prefix.length));
}
function closedRegularTree(directory, allowed, { allowEmptySubdirs = false, requireAll = null } = {}) {
  const seenFiles = requireAll ? new Set() : null;
  function regularFiles(dir, prefix = '') {
    return fs.readdirSync(dir, { withFileTypes: true }).every(entry => {
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (fold(entry.name) === '.git') return false;
        const fullChild = path.join(dir, entry.name);
        if ([...allowed].some(file => file.startsWith(`${name}/`))) {
          return regularFiles(fullChild, `${name}/`);
        }
        return allowEmptySubdirs && directoryHasOnlyEmptySubdirs(fullChild);
      }
      if (!entry.isFile() || !allowed.has(name)) return false;
      seenFiles?.add(name);
      return true;
    });
  }
  const rootStat = fs.lstatSync(directory);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !regularFiles(directory)) return false;
  if (requireAll) {
    for (const rel of requireAll) {
      if (!seenFiles.has(rel)) return false;
    }
  }
  return true;
}
function stageKind(directory) {
  // Permit only the closed runtime layout; preserve even a marked folder if it acquired a checkout, notes or links.
  const allowed = new Set([...runtimeFiles, '.claude-plugin/marketplace.json', stageMarker]);
  try {
    if (!closedRegularTree(directory, allowed)) return null;
    const read = name => readJson(path.join(directory, name));
    const manifest = read('config/plugin-source.json'), pkg = read('package.json');
    const claude = read('.claude-plugin/plugin.json'), codex = read('.codex-plugin/plugin.json');
    const catalog = read('.claude-plugin/marketplace.json');
    if (manifest.name !== PLUGIN_NAME || !stageStamp.test(manifest.version) || pkg.name !== PLUGIN_NAME ||
        pkg.version !== manifest.version || [claude, codex].some(m => m.name !== PLUGIN_NAME || m.version !== manifest.version) ||
        catalog.name !== CLAUDE_MARKETPLACE || catalog.plugins?.length !== 1 || catalog.plugins[0].name !== PLUGIN_NAME || catalog.plugins[0].source !== './') return null;
    const marker = readRawIfPresent(path.join(directory, stageMarker));
    return marker === markerText && !fs.existsSync(path.join(directory, '.mcp.json')) ? 'owned' : null;
  } catch { return null; }
}
function antigravityConfigDir(homeDir) { return path.resolve(homeDir, '.gemini', 'config'); }
function hasAntigravityConfigDir(homeDir) {
  const dir = antigravityConfigDir(homeDir);
  try { return fs.lstatSync(dir).isDirectory(); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}
const stageDigestLine = /^sha256 ([0-9a-f]{64}) (.+)$/;
const ANTIGRAVITY_REQUIRED_STAGE_FILES = ['plugin.json', 'mcp_config.json', 'hooks.json', 'config/plugin-source.json', 'config/mcp-source.json', 'package.json'];
const OPENCODE_REQUIRED_STAGE_FILES = ['config/plugin-source.json', 'config/mcp-source.json', 'package.json'];
// Forward-compatibility allowlist for legacy 1-line v2 stages (whose .bridge-installed marker
// predates per-file sha256 manifests). Add a retired POSIX relative path here when removing any
// runtime file that shipped in a legacy 1-line v2 Antigravity or OpenCode stage so upgrades from
// that release continue to pass stage ownership validation.
const LEGACY_V2_RETIRED_FILES = Object.freeze(['scripts/install.mjs', 'scripts/manifests.mjs']);

function isSafeRelativeStagePath(rel) {
  if (!rel || rel === stageMarker || rel.startsWith('/') || rel.endsWith('/') || rel.includes('\\') || /[\0\r\n]/.test(rel)) return false;
  return rel.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git');
}

function parseStageMarker(raw) {
  if (typeof raw !== 'string') return null;
  if (raw === markerText) return { version: 'v2', files: null };
  if (!raw.startsWith(markerText)) return null;
  const rest = raw.slice(markerText.length);
  if (!rest.endsWith('\n')) return null;
  const lines = rest.slice(0, -1).split('\n');
  if (!lines.length) return null;
  const files = new Map();
  for (const line of lines) {
    const match = stageDigestLine.exec(line);
    if (!match) return null;
    const [, hash, rel] = match;
    if (!isSafeRelativeStagePath(rel) || files.has(rel)) return null;
    files.set(rel, hash);
  }
  return { version: 'v2+sha256', files };
}

function buildStageMarker(directory) {
  const { files } = collectRegularTree(directory);
  const lines = [];
  for (const rel of [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (rel === stageMarker) continue;
    if (!isSafeRelativeStagePath(rel)) throw new InstallerError('Invalid staged relative path.');
    const digest = createHash('sha256').update(fs.readFileSync(path.join(directory, rel))).digest('hex');
    lines.push(`sha256 ${digest} ${rel}`);
  }
  return `${markerText}${lines.join('\n')}\n`;
}

function hasEmptySubdirs(tree) {
  const populated = new Set();
  for (const rel of tree.files.keys()) {
    for (let dir = path.posix.dirname(rel); dir !== '.' && !populated.has(dir); dir = path.posix.dirname(dir)) {
      populated.add(dir);
    }
  }
  return [...tree.dirs].some(dir => !populated.has(dir));
}

function readPrunableStageTree(candidate, stageKindFn, matchesRuntimeFiles) {
  if (stageKindFn(candidate, { allowEmptySubdirs: false }) !== 'owned') return null;
  let tree;
  try { tree = readStageTree(candidate); } catch { return null; }
  if (hasEmptySubdirs(tree)) return null;
  const parsed = parseStageMarker(tree.files.get(stageMarker)?.toString('utf8'));
  if (!parsed) return null;
  if (parsed.files) {
    if (tree.files.size !== parsed.files.size + 1) return null;
    for (const [rel, expectedHash] of parsed.files) {
      const bytes = tree.files.get(rel);
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expectedHash) return null;
    }
    return tree;
  }
  if (!matchesRuntimeFiles?.(candidate)) return null;
  try { verifyStageFiles(candidate, tree); } catch { return null; }
  return tree;
}

export function antigravityStageKind(directory, { allowEmptySubdirs = true } = {}) {
  try {
    refuseLink(directory);
    const markerPath = path.join(directory, stageMarker);
    refuseLink(markerPath);
    const parsedMarker = parseStageMarker(readRawIfPresent(markerPath));
    if (!parsedMarker) return null;
    if (parsedMarker.files && !ANTIGRAVITY_REQUIRED_STAGE_FILES.every(name => parsedMarker.files.has(name))) return null;
    const allowed = parsedMarker.files
      ? new Set([...parsedMarker.files.keys(), stageMarker])
      : new Set([...antigravityRuntimeFiles, ...LEGACY_V2_RETIRED_FILES, stageMarker]);
    if (!closedRegularTree(directory, allowed, { allowEmptySubdirs, requireAll: parsedMarker.files?.keys() ?? null })) return null;
    const read = name => readJson(path.join(directory, name));
    const agManifest = read('plugin.json'), sourceManifest = read('config/plugin-source.json'), pkg = read('package.json');
    const mcpConfig = read('mcp_config.json'), hooks = read('hooks.json');
    if (agManifest.name !== PLUGIN_NAME || agManifest.displayName !== 'Multi-Agent Bridge' || agManifest.logo !== 'assets/bridge.svg' ||
        sourceManifest.name !== PLUGIN_NAME || sourceManifest.version !== agManifest.version ||
        pkg.name !== PLUGIN_NAME || pkg.version !== agManifest.version ||
        mcpConfig?.mcpServers?.[PLUGIN_NAME]?.command !== 'node' || !object(hooks?.['multi-agent-bridge-caller'])) return null;
    return 'owned';
  } catch { return null; }
}
function pruneAntigravityBackups(prepared, homeDir, retryEnabled = process.platform === 'win32') {
  const geminiDir = path.resolve(homeDir, '.gemini');
  const configDir = antigravityConfigDir(homeDir);
  const pluginsDir = path.join(configDir, 'plugins');
  const checkParent = () => {
    refuseLink(geminiDir);
    refuseLink(configDir);
    refuseLink(pluginsDir);
  };
  checkParent();
  const backups = fs.readdirSync(configDir, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink() &&
    namedBackup(entry.name)).map(entry => path.join(configDir, entry.name)).sort().reverse();
  const owned = backups
    .map(file => ({ file, expectedTree: readPrunableStageTree(file, antigravityStageKind, prepared.antigravityMatchesRuntimeFiles) }))
    .filter(entry => entry.expectedTree);
  const keep = owned.find(entry => entry.file === prepared.antigravityBackupDirectory)?.file ?? owned[0]?.file;
  let lastError = null;
  for (const { file, expectedTree } of owned.filter(entry => entry.file !== keep)) {
    try {
      removeVerifiedTree(file, expectedTree, { timeoutMs: 1500, enabled: retryEnabled, checkParent });
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
}
function opencodeConfigDir(homeDir, env = process.env) {
  const rawExplicit = readEnv(env, 'OPENCODE_CONFIG_DIR', process.platform);
  if (/[\r\n\0]/.test(rawExplicit)) {
    throw new InstallerError('OPENCODE_CONFIG_DIR must be a local absolute path.');
  }
  const explicit = rawExplicit.trim();
  if (explicit) {
    if (!isLocalAbsolutePath(explicit, process.platform) || /^[\\/]{2}/.test(explicit) ||
        (process.platform === 'win32' && /^\\\\/.test(path.resolve(explicit))) || explicit.includes('${')) {
      throw new InstallerError('OPENCODE_CONFIG_DIR must be a local absolute path.');
    }
    return path.resolve(explicit);
  }
  const xdgConfig = readValidatedPathEnv(env, 'XDG_CONFIG_HOME');
  if (xdgConfig && isLocalAbsolutePath(xdgConfig, process.platform)) {
    return path.resolve(path.join(xdgConfig, 'opencode'));
  }
  return path.resolve(resolveOpenCodeConfigDir(env, { homeDir }) || path.join(homeDir, '.config', 'opencode'));
}
function opencodeStateDir(homeDir, env = process.env) {
  return path.resolve(resolveOpenCodeStateDir(env, { homeDir }) || path.join(homeDir, '.local', 'state', 'opencode'));
}
function isSystemLinkBoundary(directory) {
  if (process.platform === 'win32') return false;
  return ['/tmp', '/var', '/etc'].includes(path.resolve(directory));
}
function refuseOpenCodeConfigLinks(homeDir, configDir, env = process.env) {
  const resolvedConfig = path.resolve(configDir);
  const resolvedHome = path.resolve(homeDir);
  const walkUntil = boundary => {
    let current = resolvedConfig;
    while (contained(boundary, current)) {
      refuseLink(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  if (contained(resolvedHome, resolvedConfig)) {
    walkUntil(resolvedHome);
  } else {
    const boundaries = [];
    const tmpDir = path.resolve(os.tmpdir());
    boundaries.push(tmpDir);
    try { boundaries.push(realpathCanonical(tmpDir)); } catch {}
    if (process.platform !== 'win32') boundaries.push('/tmp', '/var', '/etc');
    const containing = boundaries.filter(boundary => contained(boundary, resolvedConfig));
    const baseBoundary = containing.length
      ? containing.reduce((best, candidate) => (candidate.length > best.length ? candidate : best))
      : path.parse(resolvedConfig).root;
    if (contained(baseBoundary, resolvedConfig)) {
      walkUntil(baseBoundary);
    } else {
      refuseLink(resolvedConfig);
    }
  }
  const xdgConfig = readValidatedPathEnv(env, 'XDG_CONFIG_HOME');
  if (xdgConfig && isLocalAbsolutePath(xdgConfig, process.platform)) {
    const resolvedXdg = path.resolve(xdgConfig);
    if (contained(resolvedXdg, resolvedConfig) && !isSystemLinkBoundary(resolvedXdg)) {
      refuseLink(resolvedXdg);
    }
  }
  refuseLink(resolvedConfig);
}
function hasOpenCodeInstallation(homeDir, env = process.env) {
  const configDir = opencodeConfigDir(homeDir, env);
  try { if (fs.lstatSync(configDir).isDirectory()) return true; }
  catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  const servicePath = path.join(opencodeStateDir(homeDir, env), 'service.json');
  try { return fs.lstatSync(servicePath).isFile(); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}
export function opencodeStageKind(directory, { allowEmptySubdirs = true } = {}) {
  try {
    refuseLink(directory);
    const markerPath = path.join(directory, stageMarker);
    refuseLink(markerPath);
    const parsedMarker = parseStageMarker(readRawIfPresent(markerPath));
    if (!parsedMarker) return null;
    if (parsedMarker.files && !OPENCODE_REQUIRED_STAGE_FILES.every(name => parsedMarker.files.has(name))) return null;
    const allowed = parsedMarker.files
      ? new Set([...parsedMarker.files.keys(), stageMarker])
      : new Set([...opencodeRuntimeFiles, ...LEGACY_V2_RETIRED_FILES, stageMarker]);
    if (!closedRegularTree(directory, allowed, { allowEmptySubdirs, requireAll: parsedMarker.files?.keys() ?? null })) return null;
    const read = name => readJson(path.join(directory, name));
    const sourceManifest = read('config/plugin-source.json'), sourceMcp = read('config/mcp-source.json'), pkg = read('package.json');
    const server = sourceMcp?.mcpServers?.[PLUGIN_NAME];
    if (sourceManifest.name !== PLUGIN_NAME || pkg.name !== PLUGIN_NAME || pkg.version !== sourceManifest.version ||
        server?.command !== 'node' || server.env?.MULTI_AGENT_BRIDGE_CLIENT !== 'opencode') return null;
    return 'owned';
  } catch { return null; }
}
function pruneOpenCodeBackups(prepared, homeDir, env, retryEnabled = process.platform === 'win32') {
  const configDir = prepared.opencodeConfigDir ?? opencodeConfigDir(homeDir, env);
  const checkParent = () => refuseOpenCodeConfigLinks(homeDir, configDir, env);
  checkParent();
  const backups = fs.readdirSync(configDir, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink() &&
    namedBackup(entry.name)).map(entry => path.join(configDir, entry.name)).sort().reverse();
  const owned = backups
    .map(file => ({ file, expectedTree: readPrunableStageTree(file, opencodeStageKind, prepared.opencodeMatchesRuntimeFiles) }))
    .filter(entry => entry.expectedTree);
  const keep = owned.find(entry => entry.file === prepared.opencodeBackupDirectory)?.file ?? owned[0]?.file;
  let lastError = null;
  for (const { file, expectedTree } of owned.filter(entry => entry.file !== keep)) {
    try {
      removeVerifiedTree(file, expectedTree, { timeoutMs: 1500, enabled: retryEnabled, checkParent });
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
}
// Only identical output may be destroyed. Previous software, differently configured stages, and edits
// survive without trusting filesystem timestamps or leaving an inventory of private paths on disk.
function stageComparator(directory, version) {
  const versioned = new Set(['package.json', 'config/plugin-source.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json']);
  const expected = [...runtimeFiles, stageMarker, '.claude-plugin/marketplace.json'].map(name => [name, fs.readFileSync(path.join(directory, name))]);
  return Object.assign(candidate => {
    if (stageKind(candidate) !== 'owned') return false;
    try {
      const stamp = readJson(path.join(candidate, 'package.json')).version;
      return expected.every(([name, data]) => {
        const bytes = versioned.has(name) && stamp !== version ? Buffer.from(data.toString().replaceAll(version, stamp)) : data;
        const file = path.join(candidate, name);
        return fs.statSync(file).size === bytes.length && fs.readFileSync(file).equals(bytes);
      });
    } catch { return false; }
  }, { expectedFiles: new Map(expected) });
}
/** Returns false when it kept every backup because it could not compare them with a client cache that may still need one. */
function pruneInstallationBackups(prepared, homeDir, env, retryEnabled = process.platform === 'win32') {
  const directory = path.resolve(homeDir, 'plugins');
  const checkParent = () => refuseLink(directory);
  checkParent();
  const backups = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink() &&
    namedBackup(entry.name)).map(entry => path.join(directory, entry.name)).sort().reverse();
  const owned = backups.filter(prepared.unchangedStage);
  const keep = owned.includes(prepared.backupDirectory) ? prepared.backupDirectory : owned[0];
  const removable = owned.filter(file => file !== keep);
  if (!removable.length) return true;
  // Stages of one release differ only in their stamp, but the Codex cache fence needs the exact stage Codex runs, also
  // while the bridge is turned off there or this run did not select Codex (R5G02). Keep each stage its cache holds,
  // and every stage when a cached copy or a backup cannot be read in full.
  const cached = codexCacheTrees(homeDir, env);
  const candidates = cached && removable.map(file => [file, treeFiles(file)]);
  if (!candidates || candidates.some(([, files]) => !files)) return false;
  let lastError = null;
  for (const [file, files] of candidates) {
    if (cached.some(copy => sameFiles(files, copy))) continue;
    let expectedTree;
    try {
      expectedTree = readStageTree(file);
      if (hasEmptySubdirs(expectedTree) || !prepared.unchangedStage(file)) continue;
      verifyStageFiles(file, expectedTree);
    } catch (error) {
      lastError = error;
      continue;
    }
    try {
      removeVerifiedTree(file, expectedTree, { timeoutMs: 1500, enabled: retryEnabled, checkParent });
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return true;
}
/** Every copy of this plugin in the Codex cache, under any marketplace name, as an exact tree; null when a place that may hold one cannot be read. */
function codexCacheTrees(homeDir, env) {
  // Only a path where nothing stands holds no copy; a link that does not resolve, or a folder that cannot be listed, may.
  const entries = dir => {
    try { return fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' && !fs.lstatSync(dir, { throwIfNoEntry: false })) return []; throw error; }
  };
  try {
    const home = installerCodexHome({ env, homeDir }), cache = path.join(home, 'plugins', 'cache');
    entries(home); entries(path.dirname(cache));
    const trees = entries(cache).filter(market => !market.isFile()).flatMap(market => {
      const plugin = path.join(cache, market.name, PLUGIN_NAME);
      entries(path.dirname(plugin));
      return entries(plugin).map(copy => treeFiles(path.join(plugin, copy.name)));
    });
    return trees.every(Boolean) ? trees : null;
  } catch { return null; }
}

function refuseLink(filename) {
  try {
    if (fs.lstatSync(filename).isSymbolicLink()) throw new InstallerError('Refusing to replace a symbolic link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Backup ownership is explicit. Never glob or remove older sibling backups: their names are not proof.
const backupFolder = '.multi-agent-bridge-backups';
const secureWindowsDirectory = `
$ErrorActionPreference = 'Stop'
# One complete input line; no EOF wait or module discovery in a fresh Windows profile.
$p,$temporary,$original = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())).Split([char]0)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [IO.Directory]::GetAccessControl($p,[Security.AccessControl.AccessControlSections]::Access)
$acl.SetAccessRuleProtection($true,$false)
foreach ($existing in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))) { $acl.RemoveAccessRuleSpecific($existing) }
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($p,$acl)
if ($original) {
  # Make the replacement inherit no broader rights than the existing file, even under a shared parent.
  $saved = [IO.File]::GetAccessControl($original,[Security.AccessControl.AccessControlSections]::Access)
  $saved.SetAccessRuleProtection($true,$true)
  [IO.File]::Open($temporary,[IO.FileMode]::CreateNew).Dispose()
  [IO.File]::SetAccessControl($temporary,$saved)
}
`;
function privateBackupFolder(dir, temporary, original, retryOptions) {
  const cleanupRetryOptions = {
    enabled: process.platform === 'win32',
    ...(retryOptions ?? {}),
    timeoutMs: Math.min(retryOptions?.timeoutMs ?? 500, 500),
  };
  const marker = path.join(dir, stageMarker);
  let created = false;
  cleanupRetryOptions.checkParent?.();
  try { fs.mkdirSync(dir, { mode: 0o700 }); created = true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  cleanupRetryOptions.checkParent?.();
  refuseLink(dir); refuseLink(marker);
  if (created) {
    try {
      fs.writeFileSync(marker, markerText, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      let markerRemoved = false;
      if (error?.code !== 'EEXIST') {
        try {
          retryOnSharingError(() => {
            refuseLink(dir);
            refuseLink(marker);
            try { fs.unlinkSync(marker); }
            catch (e) { if (e.code !== 'ENOENT') throw e; }
          }, cleanupRetryOptions);
          markerRemoved = true;
        } catch { /* best-effort cleanup of partial marker */ }
      }
      try {
        rmdirWithDeletePendingRetry(dir, markerRemoved ? [stageMarker] : [], cleanupRetryOptions);
      } catch { /* best-effort cleanup of unmarked backup dir */ }
      throw error;
    }
  } else if (readRawIfPresent(marker) !== markerText) {
    throw new InstallerError('The backup directory is not installer-owned. Preserve it elsewhere before installing.');
  }
  cleanupRetryOptions.checkParent?.();
  refuseLink(dir);
  restrictDirectory(dir, temporary, original);
}
function restrictDirectory(dir, temporary, original) {
  if (process.platform === 'win32') {
    checkInstallerTracing();
    // Newly created files must inherit a private DACL before any settings bytes are written.
    let powershell;
    try { powershell = pinnedPowerShellPath(process.env); }
    catch { throw new InstallerError('Cannot secure the installer backup directory.'); }
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', secureWindowsDirectory],
      { input: Buffer.from([dir, temporary, original].join('\0')).toString('base64') + '\n', windowsHide: true, timeout: 60000, stdio: ['pipe', 'ignore', 'ignore'], env: scrubChildEnv(process.env) });
    if (result.status !== 0) throw new InstallerError('Cannot set a private Windows ACL on the installer backup directory. No settings were written.');
  } else fs.chmodSync(dir, 0o700);
}

function writeTemporaryNoFollow(filename, text, { existing, mode }) {
  const flags = (existing
    ? fs.constants.O_WRONLY
    : (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL)) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filename, flags, mode);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const linked = fs.lstatSync(filename, { bigint: true });
    if (!opened.isFile() || !linked.isFile() || linked.isSymbolicLink() ||
        opened.dev !== linked.dev || opened.ino !== linked.ino) {
      throw new InstallerError('Refusing to write through a symbolic link or replaced temporary file.');
    }
    if (existing) fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, text, 'utf8');
    return opened;
  } finally {
    fs.closeSync(fd);
  }
}

/** Keep one private previous version per file, then compare and atomically publish the replacement. */
export function writeJsonAtomic(filename, value, options) {
  return writeTextAtomic(filename, jsonText(value), options);
}
function writeTextAtomic(filename, next, { expectedPrevious, label = 'marketplace', saveBackup = true, onPublished, checkParent, retryOptions } = {}) {
  const publishRetryOptions = { timeoutMs: 3000, enabled: process.platform === 'win32', ...(retryOptions ?? {}) };
  checkParent?.();
  refuseLink(filename);
  const previous = readRawIfPresent(filename);
  if (expectedPrevious !== undefined && previous !== expectedPrevious) {
    throw new InstallerError(`The ${label} changed during installation. No replacement was made; retry from the updated file.`);
  }
  if (previous === next) return null;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const dir = path.join(path.dirname(filename), backupFolder);
  const name = path.basename(filename), temporary = path.join(dir, `${name}.tmp-${randomUUID()}`);
  const backup = previous === null || !saveBackup ? null : path.join(dir, `${name}.previous`);
  const temporaryBackup = `${temporary}.prev`;
  const checkBackupDir = () => { checkParent?.(); refuseLink(dir); };
  const verifyBeforePublish = () => {
    checkParent?.();
    refuseLink(filename);
    if (readRawIfPresent(filename) !== previous) {
      throw new InstallerError(`The ${label} changed before replacement. The newer file was preserved; retry installation.`);
    }
  };
  const backupCleanupRetryOptions = {
    ...publishRetryOptions,
    timeoutMs: Math.min(publishRetryOptions.timeoutMs ?? 3000, 500),
    checkParent,
  };
  let preserveTemporaryBackup = false;
  try {
    privateBackupFolder(dir, temporary, previous === null ? null : filename, backupCleanupRetryOptions);
    checkBackupDir();
    let mode = 0o600;
    if (previous !== null) {
      const prevStat = fs.lstatSync(filename);
      if (!prevStat.isFile() || prevStat.isSymbolicLink()) throw new InstallerError('Refusing to replace a symbolic link or non-regular file.');
      mode = prevStat.mode & 0o600;
    }
    const staged = writeTemporaryNoFollow(temporary, next, { existing: process.platform === 'win32' && previous !== null, mode });
    if (backup) {
      checkBackupDir();
      refuseLink(temporaryBackup);
      refuseLink(backup);
      fs.writeFileSync(temporaryBackup, previous, { flag: 'wx', mode });
    }
    try {
      retryOnSharingError(() => {
        verifyBeforePublish();
        refuseLink(dir);
        refuseLink(temporary);
        try {
          if (previous === null) fs.linkSync(temporary, filename);
          else fs.renameSync(temporary, filename);
        } catch (publishErr) {
          if (staged?.ino) {
            let current = null;
            try { current = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false }); } catch {}
            if (current?.ino === staged.ino && current.dev === staged.dev) {
              throw { __alreadyPublished: true, error: publishErr };
            }
          }
          throw publishErr;
        }
      }, publishRetryOptions);
    } catch (error) {
      if (error && typeof error === 'object' && error.__alreadyPublished) {
        if (backup) preserveTemporaryBackup = true;
        onPublished?.();
        throw error.error;
      }
      // If publication reported an error, only the staged file's identity proves it reached the destination.
      // Identical JSON from a competing writer (e.g. EEXIST on first creation) is not ours to undo.
      if (staged?.ino) {
        let current = null;
        try { current = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false }); } catch {}
        if (current?.ino === staged.ino && current.dev === staged.dev) {
          if (backup) preserveTemporaryBackup = true;
          onPublished?.();
        }
      }
      throw error;
    }
    onPublished?.();
    if (backup) {
      preserveTemporaryBackup = true;
      retryOnSharingError(() => {
        checkBackupDir();
        refuseLink(temporaryBackup);
        refuseLink(backup);
        fs.renameSync(temporaryBackup, backup);
      }, publishRetryOptions);
      preserveTemporaryBackup = false;
    }
  } finally {
    // After publication a leftover name in the private folder is not a failed write; before it, the first error stands.
    const cleanupFiles = preserveTemporaryBackup ? [temporary] : [temporary, temporaryBackup];
    const cleanupRetryOptions = { ...publishRetryOptions, timeoutMs: Math.min(publishRetryOptions.timeoutMs ?? 3000, 500) };
    for (const file of cleanupFiles) {
      try {
        retryOnSharingError(() => {
          checkBackupDir();
          refuseLink(file);
          try { fs.unlinkSync(file); }
          catch (e) { if (e.code !== 'ENOENT') throw e; }
        }, cleanupRetryOptions);
      } catch {}
    }
  }
  return backup;
}

function permissionRuleMatches(rule, toolName) {
  if (typeof rule !== 'string' || rule.includes('(')) return false;
  if (rule === toolName || toolName.startsWith(`${rule}__`)) return true;
  if (!rule.includes('*')) return false;
  const pattern = rule.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`).test(toolName);
}

// The installer's own locks use the shared lock protocol but guard installer files, not the message ledger, so the
// ledger's offline copy-and-pin recovery cannot clear them. Name the exact folder and the installer's own step instead.
// A failure inside the callback is not a lock failure and passes through unchanged. The guard is never broken here.
function withInstallerLock(directory, guarded, callback) {
  refuseLink(directory);
  let entered = false;
  try { return withStateLock(directory, () => { entered = true; return callback(); }, { waitMs: process.platform === 'win32' ? 15000 : 5000 }); }
  catch (error) {
    if (entered) throw error;
    const lockName = path.basename(directory);
    const clear = `stop every bridge installer, check ${guarded}, then delete the folder ${lockName} and run the installer again. Never delete it while an installer runs. This lock is not part of the bridge's message state: copying or re-pinning state does not clear it.`;
    if (error.reason === 'state_busy') throw new InstallerError(`Another bridge installer holds the lock ${lockName}. Wait for it to finish, then retry. If no installer is running and this persists, ${clear}`);
    if (error.code === 'LOCK_INCOMPLETE') throw new InstallerError(`The installer lock ${lockName} has an owner record that cannot be verified. If another installer is just starting, retry after it finishes. Otherwise ${clear}`);
    if (error.code === 'LOCK_RECOVERY_INTERRUPTED') throw new InstallerError(`The installer lock ${lockName} was left by an installer that stopped, and the next installer's recovery of it was interrupted. To clear it, ${clear}`);
    if (error.code === 'LOCK_LINKS_UNSUPPORTED') throw new InstallerError(`The installer cannot lock ${lockName}: its volume does not support hard links, which the installer's locks need. Run the installer with your home folder, and CLAUDE_CONFIG_DIR if you set it, on a local volume that supports hard links. Check ${guarded}.`);
    throw new InstallerError(`The installer could not use its lock folder ${lockName} for ${guarded}: ${installerMessage(error)}`);
  }
}

/** Explicit, narrow user-level grant for Claude's outbound bridge tool. */
export function grantClaudeSendPermission({ homeDir = os.homedir(), env = process.env, preview = false, liveUpgrade } = {}) {
  checkInstallerTracing(env);
  const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
  const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
  const configDir = claudeConfigDir(homeDir, env);
  const checkParent = () => refuseLink(configDir);
  checkParent();
  const settingsPath = path.join(configDir, 'settings.json');
  const lockDirectory = path.join(configDir, `.${PLUGIN_NAME}-permissions-lock`);
  const plan = () => {
    const previous = readRawIfPresent(settingsPath);
    let settings;
    try { settings = previous === null ? {} : JSON.parse(previous.replace(/^\uFEFF/, '')); }
    catch { throw new InstallerError('Claude settings.json is not valid JSON. No permission was added.'); }
    if (!object(settings) || (settings.permissions !== undefined && !object(settings.permissions))) {
      throw new InstallerError('Claude settings.json must contain an object with optional object permissions. No permission was added.');
    }
    const permissions = settings.permissions || {};
    for (const field of ['allow', 'ask', 'deny']) {
      if (permissions[field] !== undefined && (!Array.isArray(permissions[field]) ||
          permissions[field].some(rule => typeof rule !== 'string'))) {
        throw new InstallerError(`Claude permissions.${field} must be an array of strings. No permission was added.`);
      }
    }
    for (const field of ['deny', 'ask']) {
      if (permissions[field]?.some(rule => permissionRuleMatches(rule, CLAUDE_SEND_PERMISSION) ||
          LEGACY_SEND_PERMISSIONS.some(legacyRule => permissionRuleMatches(rule, legacyRule)))) {
        throw new InstallerError(`Claude permissions.${field} already matches the outbound bridge tool. Resolve that rule in Claude before granting access.`);
      }
    }
    if (preview || permissions.allow?.includes(CLAUDE_SEND_PERMISSION)) {
      return { settingsPath, rule: CLAUDE_SEND_PERMISSION, added: false, backup: null };
    }
    settings.permissions = { ...permissions, allow: [...(permissions.allow || []), CLAUDE_SEND_PERMISSION] };
    const nextText = jsonText(settings);
    let published = false;
    try {
      const backup = writeJsonAtomic(settingsPath, settings, {
        expectedPrevious: previous,
        label: 'Claude settings',
        checkParent,
        onPublished: () => { published = true; },
        retryOptions: fileRetryOptions,
      });
      return { settingsPath, rule: CLAUDE_SEND_PERMISSION, added: true, backup };
    } catch (error) {
      if (published) {
        try {
          checkParent();
          refuseLink(settingsPath);
          const current = readRawIfPresent(settingsPath);
          if (current !== previous) {
            if (current === nextText) {
              if (previous === null) {
                retryOnSharingError(() => {
                  checkParent();
                  refuseLink(settingsPath);
                  try { fs.unlinkSync(settingsPath); }
                  catch (e) { if (e.code !== 'ENOENT') throw e; }
                }, fileRetryOptions);
              } else {
                writeTextAtomic(settingsPath, previous, {
                  expectedPrevious: current,
                  label: 'Claude settings',
                  saveBackup: false,
                  checkParent,
                  retryOptions: fileRetryOptions,
                });
              }
            } else if (current === null) {
              if (previous !== null) {
                throw new InstallerError('The prior Claude settings.json was removed externally and could not be restored.');
              }
            } else {
              throw new InstallerError('Claude settings.json changed externally and was preserved.');
            }
          }
        } catch (rollbackError) {
          throw new InstallerError(`${installerMessage(error)} Rollback of Claude settings.json could not finish (${installerMessage(rollbackError)}). Inspect Claude settings.json before retrying.`);
        }
      }
      throw error;
    }
  };
  return preview ? plan() : withInstallerLock(lockDirectory, 'Claude settings.json', plan);
}

function mapLegacyPermissionRule(rule) {
  if (typeof rule !== 'string') return null;
  const legacy = LEGACY_RELEASES.find(entry => rule === entry.prefix || rule.startsWith(`${entry.prefix}__`));
  if (!legacy) return null;
  if (rule === legacy.prefix) return { legacy, next: TOOL_PREFIX };
  const rest = rule.slice(legacy.prefix.length + 2);
  const match = /^([A-Za-z0-9_*-]+)(\(.*\))?$/.exec(rest);
  if (!match) return { legacy, next: `${TOOL_PREFIX}__${rest}` };
  const [, tool, argsSuffix = ''] = match;
  let mapped = tool;
  if (tool === 'send_to_codex') mapped = 'send';
  else if (tool === 'send_to_claude') mapped = null;
  else if (tool === 'list_codex_threads' || tool === 'list_codex_chats' || tool === 'list_claude_sessions') mapped = 'list_conversations';
  return { legacy, next: mapped ? `${TOOL_PREFIX}__${mapped}${argsSuffix}` : null };
}

/** Migrate user choices before applying the normal narrow send grant. */
function migrateClaudeSettings({ homeDir, env, log, keepLegacyPlugins, retired, saveBackup = true, liveUpgrade }) {
  const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
  const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
  const configDir = claudeConfigDir(homeDir, env);
  const checkParent = () => refuseLink(configDir);
  checkParent();
  const filename = path.join(configDir, 'settings.json');
  if (!fs.existsSync(filename)) return;
  withInstallerLock(path.join(configDir, `.${PLUGIN_NAME}-permissions-lock`), 'Claude settings.json', () => {
    checkParent();
    refuseLink(filename);
    const previous = readRawIfPresent(filename);
    if (previous === null) return;
    const settings = parseInstallerJson(previous, 'Claude settings.json');
    if (!object(settings)) throw new InstallerError('Claude settings.json must contain an object. No migration was made.');
    let changed = false;
    for (const field of ['allow', 'ask', 'deny']) {
      const rules = settings.permissions?.[field];
      if (!Array.isArray(rules)) continue;
      const existing = new Set(rules);
      const emitted = new Set();
      const updated = [];
      for (const rule of rules) {
        const mapped = mapLegacyPermissionRule(rule);
        if (!mapped) {
          if (!emitted.has(rule)) { updated.push(rule); emitted.add(rule); }
          continue;
        }
        const { legacy, next } = mapped;
        const keep = keepLegacyPlugins.has(legacy.plugin);
        if (keep) {
          if (!emitted.has(rule)) { updated.push(rule); emitted.add(rule); }
          if (next && !existing.has(next) && !emitted.has(next)) {
            updated.push(next); emitted.add(next); changed = true;
          }
        } else {
          changed = true;
          if (next && !existing.has(next) && !emitted.has(next)) {
            updated.push(next); emitted.add(next);
          }
        }
      }
      settings.permissions[field] = updated;
    }
    if (object(settings.enabledPlugins)) {
      for (const id of Object.keys(settings.enabledPlugins)) {
        if (retired.has(id)) {
          delete settings.enabledPlugins[id]; changed = true;
        }
      }
    }
    if (!changed) return;
    const backup = writeJsonAtomic(filename, settings, {
      expectedPrevious: previous,
      label: 'Claude settings',
      saveBackup,
      checkParent,
      retryOptions: fileRetryOptions,
    });
    log('Migrated Claude bridge permission rules and enabled-plugin entries in settings.json.');
    if (backup) log(`Previous Claude settings backup: ${backupFolder}/settings.json.previous`);
  });
}

const matchLegacyRelease = id => typeof id === 'string'
  ? LEGACY_RELEASES.find(entry => id === entry.plugin || id.startsWith(`${entry.plugin}@`)) ?? null
  : null;

const codexConfigPath = ({ homeDir, env }) => path.join(installerCodexHome({ env, homeDir }), 'config.toml');

// A TOML 1.0 reader for Codex's config.toml. Registrations can be written as headers, dotted keys or inline
// tables, so membership comes from the whole grammar and never from matching lines. It is stricter than TOML
// where a lenient reading could misplace a key; anything it cannot read stops the installer before changes.
const tomlTables = new WeakSet(), tomlSpans = new WeakMap();
const tomlNumber = /^(?:[+-]?(?:0|[1-9](?:_?\d)*)(?:(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)|[+-]?(?:inf|nan)|0x[\dA-Fa-f](?:_?[\dA-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const tomlDate = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;
export function parseToml(text) {
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const fail = reason => { throw new InstallerError(`line ${text.slice(0, i).split('\n').length}: ${reason}`); };
  const fixed = new WeakSet(), defined = new WeakSet(), dotted = new WeakSet(), arrayTables = new WeakSet();
  const table = () => { const t = Object.create(null); tomlTables.add(t); tomlSpans.set(t, Object.create(null)); return t; };
  const freeze = value => {
    if (Array.isArray(value)) value.forEach(freeze);
    else if (tomlTables.has(value)) { fixed.add(value); Object.values(value).forEach(freeze); }
  };
  const control = c => (c < ' ' && c !== '\t') || c === '\x7F';
  const space = () => { while (text[i] === ' ' || text[i] === '\t') i++; };
  const newline = () => text[i] === '\n' ? 1 : text[i] === '\r' && text[i + 1] === '\n' ? 2 : 0;
  const blank = () => {
    for (;;) {
      space();
      if (text[i] === '#') while (i < text.length && !newline()) i++;
      const n = newline(); if (!n) return; i += n;
    }
  };
  const escape = () => {
    const c = text[i + 1], simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
    if (Object.hasOwn(simple, c)) { i += 2; return simple[c]; }
    const digits = c === 'u' ? 4 : c === 'U' ? 8 : 0, hex = text.slice(i + 2, i + 2 + digits);
    const code = digits && hex.length === digits && /^[\dA-Fa-f]+$/.test(hex) ? parseInt(hex, 16) : -1;
    if (code < 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) fail('invalid escape');
    i += 2 + digits; return String.fromCodePoint(code);
  };
  const quoted = () => {
    const quote = text[i]; let out = '';
    if (text.startsWith(quote.repeat(3), i)) {
      i += 3; i += newline();
      for (;;) {
        if (i >= text.length) fail('unterminated string');
        if (text.startsWith(quote.repeat(3), i)) {
          let n = 3; while (text[i + n] === quote) n++;
          if (n > 5) fail('unterminated string');
          i += n; return out + quote.repeat(n - 3);
        }
        if (quote === '"' && text[i] === '\\') {
          let j = i + 1; while (text[j] === ' ' || text[j] === '\t') j++;
          const before = i; i = j;
          if (newline()) { while (text[i] === ' ' || text[i] === '\t' || newline()) i += newline() || 1; continue; }
          i = before; out += escape(); continue;
        }
        const n = newline();
        if (n) { out += text.slice(i, i + n); i += n; continue; }
        if (control(text[i])) fail('control character in a string');
        out += text[i++];
      }
    }
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined || c === '\n' || c === '\r') fail('unterminated string');
      if (c === quote) { i++; return out; }
      if (quote === '"' && c === '\\') { out += escape(); continue; }
      if (control(c)) fail('control character in a string');
      out += c; i++;
    }
  };
  const simpleKey = () => {
    if (text[i] === '"' || text[i] === "'") {
      if (text.startsWith(text[i].repeat(3), i)) fail('a key cannot be a multi-line string');
      return quoted();
    }
    const start = i; while (i < text.length && /[\w-]/.test(text[i])) i++;
    if (start === i) fail('expected a key');
    return text.slice(start, i);
  };
  const key = () => {
    const parts = [simpleKey()];
    for (;;) { space(); if (text[i] !== '.') return parts; i++; space(); parts.push(simpleKey()); }
  };
  const value = () => {
    const c = text[i];
    if (c === '"' || c === "'") return quoted();
    if (c === '[') {
      i++; const list = [];
      for (;;) {
        blank(); if (text[i] === ']') { i++; return list; }
        list.push(value()); blank();
        if (text[i] === ',') i++; else if (text[i] === ']') { i++; return list; } else fail('expected , or ] in an array');
      }
    }
    if (c === '{') {
      i++; const t = table(); space();
      if (text[i] !== '}') for (;;) {
        space(); assign(t); space();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') break;
        fail('expected , or } in an inline table');
      }
      i++; freeze(t); return t;
    }
    const start = i, scalar = /[\w+\-.:]/;
    while (i < text.length && scalar.test(text[i])) i++;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text.slice(start, i)) && text[i] === ' ' && /^\d{2}:/.test(text.slice(i + 1, i + 4))) {
      i++; while (i < text.length && scalar.test(text[i])) i++;
    }
    const token = text.slice(start, i);
    if (token === 'true' || token === 'false') return token === 'true';
    if (tomlNumber.test(token) || tomlDate.test(token)) return Object.freeze({ toml: token });
    return fail('unsupported value');
  };
  const assign = target => {
    const parts = key(); space();
    if (text[i] !== '=') fail('expected =');
    i++; space();
    const start = i, result = value();
    let t = target;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(t, part)) { const child = table(); dotted.add(child); t[part] = child; }
      else if (!dotted.has(t[part]) || fixed.has(t[part])) fail('cannot add keys to this entry');
      t = t[part];
    }
    const name = parts.at(-1);
    if (Object.hasOwn(t, name)) fail('duplicate key');
    t[name] = result;
    if (typeof result === 'boolean') tomlSpans.get(t)[name] = { start, end: i };
  };
  const header = list => {
    const parts = key();
    if (!text.startsWith(list ? ']]' : ']', i)) fail('expected ]');
    i += list ? 2 : 1;
    let t = root;
    for (const [n, part] of parts.entries()) {
      const last = n === parts.length - 1;
      let child = Object.hasOwn(t, part) ? t[part] : undefined;
      if (last && list) {
        if (child === undefined) { child = []; arrayTables.add(child); t[part] = child; }
        else if (!arrayTables.has(child)) fail('cannot redefine this entry');
        const entry = table(); child.push(entry); return entry;
      }
      if (child === undefined) { child = table(); t[part] = child; }
      else if (arrayTables.has(child) && !last) child = child.at(-1);
      else if (!tomlTables.has(child) || fixed.has(child) || (last && (dotted.has(child) || defined.has(child)))) fail('cannot redefine this entry');
      if (last) defined.add(child);
      t = child;
    }
    return t;
  };
  const root = table();
  let current = root;
  for (;;) {
    blank();
    if (i >= text.length) return root;
    if (text[i] === '[') { const list = text[i + 1] === '['; i += list ? 2 : 1; space(); current = header(list); }
    else assign(current);
    space();
    if (text[i] === '#') while (i < text.length && !newline()) i++;
    if (i < text.length && !newline()) fail('expected the end of the line');
  }
}

/** Codex's plugin registrations and marketplaces, read from its configuration with the TOML grammar. */
function codexConfig({ homeDir, env }) {
  const filename = codexConfigPath({ homeDir, env }), text = readRawIfPresent(filename) ?? '';
  const refuse = reason => new InstallerError(`Cannot read the Codex configuration config.toml (${reason}). The installer cannot tell which bridge registrations Codex has, so it changed nothing. Correct the file so that Codex can read it, then run the installer again.`);
  let doc; try { doc = parseToml(text); } catch (error) { throw refuse(installerMessage(error)); }
  const section = name => {
    const value = doc[name] ?? parseToml('');
    if (!tomlTables.has(value)) throw refuse(`${name} is not a table`);
    return value;
  };
  const plugins = new Map(), marketplaces = section('marketplaces');
  for (const [id, entry] of Object.entries(section('plugins'))) {
    if (!tomlTables.has(entry) || !['boolean', 'undefined'].includes(typeof entry.enabled)) throw refuse('invalid plugin table or non-boolean enabled setting');
    plugins.set(id, { enabled: entry.enabled, table: entry });
  }
  return { filename, text, plugins, marketplaces };
}

/** Rewrite only the boolean token of one plugin's `enabled` key. Returns null when the plugin is absent or already set. */
function setCodexPluginEnabled({ homeDir, env, id, enabled, saveBackup = true, liveUpgrade }) {
  const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
  const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
  const codexDir = installerCodexHome({ env, homeDir });
  const checkCodexParent = () => refuseLink(codexDir);
  checkCodexParent();
  const config = codexConfig({ homeDir, env }), plugin = config.plugins.get(id);
  if (!plugin || plugin.enabled === enabled) return null;
  const span = tomlSpans.get(plugin.table).enabled;
  if (!span) throw new InstallerError(`Cannot locate the boolean enabled key of the legacy bridge plugin in config.toml. Turn it ${enabled ? 'on' : 'off'} in Codex; the configuration was not changed.`);
  const next = config.text.slice(0, span.start) + String(enabled) + config.text.slice(span.end);
  return writeTextAtomic(config.filename, next, {
    expectedPrevious: config.text,
    label: 'Codex configuration',
    saveBackup,
    checkParent: checkCodexParent,
    retryOptions: fileRetryOptions,
  });
}

function matchesRepos(source, repos) {
  return typeof source === 'string' && repos.some(repo =>
    [repo, `https://github.com/${repo}`, `https://github.com/${repo}.git`].includes(source));
}
function legacyLocalStage(homeDir, legacy) {
  const dir = path.join(homeDir, 'plugins', legacy.plugin);
  try {
    if (!fs.lstatSync(dir).isDirectory() || fs.existsSync(path.join(dir, '.git'))) return null;
    const read = file => readJson(path.join(dir, file));
    const pkg = read('package.json'), market = read('.claude-plugin/marketplace.json');
    if (pkg.name !== legacy.packageName || !stageStamp.test(pkg.version) || market.name !== legacy.localMarketplace ||
        market.plugins?.length !== 1 || market.plugins[0].name !== legacy.plugin || market.plugins[0].source !== './') return null;
    return ['config/plugin-source.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'].every(file => {
      const manifest = read(file); return manifest.name === legacy.plugin && manifest.version === pkg.version;
    }) ? dir : null;
  } catch { return null; }
}
function releasedPersonalRow(row, pluginName) {
  return row?.name === pluginName && row.source?.source === 'local' && row.source.path === `./plugins/${pluginName}`;
}
function officialCodexMarket(marketplaces, legacy) {
  // Do not infer a source from a marketplace name or a table with other settings.
  const entry = marketplaces[legacy.gitMarketplace];
  if (!tomlTables.has(entry) || !Object.keys(entry).every(key => ['source', 'source_type'].includes(key)) ||
      entry.source_type !== 'git' || !matchesRepos(entry.source, legacy.repos)) return null;
  return { retireable: matchesRepos(entry.source, legacy.retireGitMarketplaceRepos) };
}
const pluginSelector = entry => entry.id || entry.pluginId || (entry.name?.includes('@') || !entry.marketplace ? entry.name : `${entry.name}@${entry.marketplace}`);

/** Retire verified user registrations from 0.x and 1.x releases only. An unknown source, scope, or dependent keeps its registration. */
export function migrateLegacyInstallation({ homeDir = os.homedir(), env = process.env,
  execute = clientRunner(env), log = console.log, claude = true, codex = true, saveSettingsBackup = true, onPending = () => {}, liveUpgrade } = {}) {
  checkEnvironment(env);
  if (!claude && !codex) return;
  for (const app of ['claude', 'codex']) if (app === 'claude' ? claude : codex) execute(app, ['--version']);
  const removals = [], retired = new Set(), retiredPlugins = new Set(), retainedLegacyPlugins = new Set();
  const localStages = new Map(LEGACY_RELEASES.map(legacy => [legacy.plugin, legacyLocalStage(homeDir, legacy)]));
  let pending = false;
  const marketplace = (app, name) => ({ app, args: ['plugin', 'marketplace', 'remove', name, '--json'], done: `Removed ${app} marketplace ${name}` });
  if (claude) {
    const plugins = readList(execute('claude', ['plugin', 'list', '--json']), 'plugins');
    const markets = readList(execute('claude', ['plugin', 'marketplace', 'list', '--json']), 'marketplaces');
    const verifiedMarkets = new Map(); // marketName -> { legacy, retireable }
    const knownLegacyMarketNames = new Set(LEGACY_RELEASES.flatMap(entry => [entry.localMarketplace, entry.gitMarketplace]));
    for (const market of markets.filter(row => knownLegacyMarketNames.has(row.name))) {
      const localOwner = LEGACY_RELEASES.find(entry => entry.localMarketplace === market.name);
      const gitOwner = LEGACY_RELEASES.find(entry => entry.gitMarketplace === market.name);
      const legacy = localOwner ?? gitOwner;
      if (markets.filter(row => row.name === market.name).length !== 1 || (market.scope && market.scope !== 'user')) {
        if (localOwner || market.name !== 'keeveeg' || plugins.some(row => matchLegacyRelease(pluginSelector(row))?.gitMarketplace === market.name)) pending = true;
        continue;
      }
      const entry = market.source || registeredPath(market) ? market
        : optionalJson(path.join(claudeConfigDir(homeDir, env), 'plugins', 'known_marketplaces.json'))?.[market.name];
      const location = registeredPath(entry), src = entry?.source;
      if (localOwner) {
        const local = localStages.get(localOwner.plugin);
        if (local && location && samePath(location, local)) verifiedMarkets.set(market.name, { legacy: localOwner, retireable: true });
        else pending = true;
      } else if (gitOwner) {
        const repoUrl = src?.source === 'github' ? src.repo : src?.source === 'git' ? src.url : null;
        if (src && !src.path && matchesRepos(repoUrl, gitOwner.repos)) {
          verifiedMarkets.set(market.name, { legacy: gitOwner, retireable: matchesRepos(repoUrl, gitOwner.retireGitMarketplaceRepos) });
        } else if (market.name !== 'keeveeg' || plugins.some(row => matchLegacyRelease(pluginSelector(row))?.gitMarketplace === market.name)) {
          pending = true;
        }
      }
    }
    const retainedMarkets = new Set();
    for (const entry of plugins) {
      const selector = pluginSelector(entry);
      const market = selector?.split('@')[1];
      const legacy = matchLegacyRelease(selector);
      const marketInfo = verifiedMarkets.get(market);
      if (legacy && marketInfo && marketInfo.legacy.plugin === legacy.plugin && entry.scope === 'user' && !entry.projectPath) {
        retired.add(selector);
        retiredPlugins.add(legacy.plugin);
        removals.push({ app: 'claude', args: ['plugin', 'uninstall', selector, '--scope', 'user', '--json'], done: `Removed claude plugin ${publicPluginLabel(selector)} (user)` });
      } else {
        if (market) retainedMarkets.add(market);
        if (legacy) { retainedLegacyPlugins.add(legacy.plugin); pending = true; }
      }
    }
    for (const [marketName, info] of verifiedMarkets) {
      if (info.retireable && !retainedMarkets.has(marketName)) removals.push(marketplace('claude', marketName));
    }
  }
  if (codex) {
    const config = codexConfig({ homeDir, env });
    const agentsDir = path.resolve(homeDir, '.agents');
    const agentsPluginsDir = path.join(agentsDir, 'plugins');
    const marketplacePath = path.join(agentsPluginsDir, 'marketplace.json');
    refuseLink(agentsDir);
    refuseLink(agentsPluginsDir);
    refuseLink(marketplacePath);
    const catalog = optionalJson(marketplacePath);
    const catalogPlugins = Array.isArray(catalog?.plugins) ? catalog.plugins : null;
    const personalByPlugin = new Map();
    const officialByMarket = new Map();
    for (const legacy of LEGACY_RELEASES) {
      const local = localStages.get(legacy.plugin);
      if (local && catalogPlugins && catalogPlugins.filter(row => row?.name === legacy.plugin).length === 1 &&
          catalogPlugins.some(row => releasedPersonalRow(row, legacy.plugin))) {
        personalByPlugin.set(legacy.plugin, catalog.name);
      }
      const official = officialCodexMarket(config.marketplaces, legacy);
      if (official) officialByMarket.set(legacy.gitMarketplace, { legacy, ...official });
    }
    const retainedMarkets = new Set();
    for (const id of config.plugins.keys()) {
      const market = id.split('@')[1];
      const legacy = matchLegacyRelease(id);
      if (!legacy) {
        if (market && LEGACY_RELEASES.some(entry => entry.gitMarketplace === market)) retainedMarkets.add(market);
        continue;
      }
      const personal = personalByPlugin.get(legacy.plugin);
      const official = officialByMarket.get(market);
      if (!(personal && market === personal || official && official.legacy.plugin === legacy.plugin)) {
        if (market) retainedMarkets.add(market);
        pending = true;
        continue;
      }
      removals.push({ app: 'codex', args: ['plugin', 'remove', id, '--json'], done: `Removed codex plugin ${publicPluginLabel(id)}`,
        fallback() {
          const backup = setCodexPluginEnabled({ homeDir, env, id, enabled: false, liveUpgrade }); pending = true;
          if (market) retainedMarkets.add(market);
          log(`Turned off codex plugin ${publicPluginLabel(id)}. Codex could not remove it. Restart Codex and run the installer again to remove it.`);
          if (backup) log(`Previous Codex configuration backup: ${backupFolder}/config.toml.previous`);
        } });
    }
    for (const legacy of LEGACY_RELEASES) {
      if (!Object.hasOwn(config.marketplaces, legacy.gitMarketplace)) continue;
      const official = officialByMarket.get(legacy.gitMarketplace);
      if (official) {
        if (official.retireable) {
          removals.push({ ...marketplace('codex', legacy.gitMarketplace), skip: () => retainedMarkets.has(legacy.gitMarketplace) });
        }
      } else if (legacy.gitMarketplace !== 'keeveeg' || [...config.plugins.keys()].some(id => matchLegacyRelease(id)?.gitMarketplace === legacy.gitMarketplace)) {
        pending = true;
      }
    }
  }
  for (const { app, args, options, done, fallback, skip } of removals) {
    if (skip?.()) continue;
    try { execute(app, args, options); log(done); } catch (error) {
      if (!fallback) throw error;
      fallback();
    }
  }
  if (claude) {
    const keepLegacyPlugins = new Set(LEGACY_RELEASES
      .filter(legacy => retainedLegacyPlugins.has(legacy.plugin) || !retiredPlugins.has(legacy.plugin))
      .map(legacy => legacy.plugin));
    migrateClaudeSettings({ homeDir, env, log, keepLegacyPlugins, retired, saveBackup: saveSettingsBackup, liveUpgrade });
  }
  if (pending) { onPending(); log('Legacy cleanup is incomplete. Unverified registrations or other scopes were preserved; review them in the owning application.'); }
  // Legacy releases may have unmarked directories. Removing registrations does not prove ownership of source or backups.
}

function codexMarketplacePlan(filename, content = readRawIfPresent(filename)) {
  const marketplace = (content === null ? null : parseInstallerJson(content, 'the personal marketplace')) ?? {
    name: 'personal', interface: { displayName: 'Personal' }, plugins: [],
  };
  if (!object(marketplace) || typeof marketplace.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(marketplace.name) || !Array.isArray(marketplace.plugins)) {
    throw new InstallerError('The existing personal marketplace must have a valid name and plugins array.');
  }
  const matches = marketplace.plugins.filter(entry => entry?.name === PLUGIN_NAME);
  if (matches.length > 1) throw new InstallerError('The personal marketplace contains duplicate entries for this plugin.');
  const source = { source: 'local', path: `./plugins/${PLUGIN_NAME}` };
  if (matches.length) {
    if (matches[0].source?.source !== source.source || matches[0].source?.path !== source.path) {
      throw new InstallerError('The personal marketplace already has this plugin name with a different source. Resolve the conflict before installing.');
    }
    // Preserve existing policy choices, metadata, order, and unrelated entries.
    matches[0].policy = { installation: 'AVAILABLE', authentication: 'ON_INSTALL', ...(matches[0].policy ?? {}) };
    matches[0].category ??= 'Productivity';
  } else {
    marketplace.plugins.push({ name: PLUGIN_NAME, source,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' });
  }
  return marketplace;
}

function checkedSource(root, relative) {
  const filename = path.join(root, relative);
  if (!contained(root, filename) || !contained(root, realpathCanonical(filename)) || !fs.lstatSync(filename).isFile()) {
    throw new InstallerError('Runtime file must be a regular file inside the source tree.');
  }
  return filename;
}

function assertSidecarDirectoryOwned(sidecarDir) {
  if (!fs.existsSync(sidecarDir)) return;
  const stat = fs.lstatSync(sidecarDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new InstallerError('The Antigravity sidecar directory is not installer-owned. Preserve it elsewhere before installing.');
  }
  const entries = fs.readdirSync(sidecarDir, { withFileTypes: true });
  if (entries.length === 0) return;
  const markerPath = path.join(sidecarDir, stageMarker);
  const ownedEntries = entries.every(entry => {
    if (entry.isSymbolicLink()) return false;
    if (entry.name === 'sidecar.json' || entry.name === stageMarker) return entry.isFile();
    if (entry.name === backupFolder) return entry.isDirectory();
    return false;
  });
  if (!ownedEntries || readRawIfPresent(markerPath) !== markerText) {
    throw new InstallerError('The Antigravity sidecar directory is not installer-owned. Preserve it elsewhere before installing.');
  }
}

function combineRollbackErrors(failures) {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new InstallerError(failures.map(installerMessage).join(' '));
}

function removeInstallerBackupDirIfEmpty(backupDir, retryOptions) {
  const stat = fs.lstatSync(backupDir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new InstallerError('Refusing to replace a symbolic link.');
  if (!stat.isDirectory()) return;
  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  if (entries.length === 0) {
    retryOnSharingError(() => {
      refuseLink(backupDir);
      try { fs.rmdirSync(backupDir); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }, retryOptions);
  } else if (entries.length === 1 && entries[0].name === stageMarker &&
      entries[0].isFile() && !entries[0].isSymbolicLink()) {
    const backupMarkerPath = path.join(backupDir, stageMarker);
    refuseLink(backupMarkerPath);
    if (readRawIfPresent(backupMarkerPath) === markerText) {
      let markerUnlinked = false;
      retryOnSharingError(() => {
        refuseLink(backupDir);
        refuseLink(backupMarkerPath);
        try {
          fs.unlinkSync(backupMarkerPath);
          markerUnlinked = true;
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }, retryOptions);
      try {
        rmdirWithDeletePendingRetry(backupDir, [stageMarker], retryOptions);
      } catch (error) {
        if (markerUnlinked) {
          try {
            retryOnSharingError(() => {
              refuseLink(backupDir);
              refuseLink(backupMarkerPath);
              try {
                fs.writeFileSync(backupMarkerPath, markerText, { flag: 'wx', mode: 0o600 });
              } catch (writeErr) {
                if (writeErr.code !== 'EEXIST') throw writeErr;
                refuseLink(backupMarkerPath);
                if (readRawIfPresent(backupMarkerPath) !== markerText) throw writeErr;
              }
            }, { ...retryOptions, timeoutMs: Math.min(retryOptions?.timeoutMs ?? 500, 500) });
          } catch { /* best-effort restore of ownership marker */ }
        }
        throw error;
      }
    }
  }
}

function wrapOpenCodeLockError(error) {
  if (process.platform === 'win32' && ['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) {
    return new InstallerError(`Could not replace the OpenCode bridge files because it is in use (${error.code}). Fully quit OpenCode (TUI, Desktop, Web, and ACP), run \`opencode service stop\` (or stop any running bridge MCP server), then retry.`);
  }
  return error;
}

function opencodeManualSnippet(serverEntry) {
  return jsonText({ mcp: { servers: { [PLUGIN_NAME]: serverEntry } } }).trimEnd();
}

/**
 * Pure-JS JSONC parser check (zero dependencies): safely strips // line comments,
 * block comments, and trailing commas before } or ] while respecting double-quoted strings
 * and escapes, then parses and requires a plain JSON object. Returns null if invalid.
 */
function tryParseJsoncObject(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/^\uFEFF/, '');
  let noComments = '';
  let inString = false;
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (inString) {
      noComments += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) {
          noComments += text[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i + 1 < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      noComments += ' ';
      continue;
    }
    noComments += ch;
    i++;
  }
  let stripped = '';
  inString = false;
  for (let i = 0; i < noComments.length;) {
    const ch = noComments[i];
    if (inString) {
      stripped += ch;
      if (ch === '\\') {
        if (i + 1 < noComments.length) {
          stripped += noComments[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      i++;
      continue;
    }
    if (ch === ',') {
      let prev = stripped.length - 1;
      while (prev >= 0 && (stripped[prev] === ' ' || stripped[prev] === '\t' || stripped[prev] === '\r' || stripped[prev] === '\n')) prev--;
      let j = i + 1;
      while (j < noComments.length && (noComments[j] === ' ' || noComments[j] === '\t' || noComments[j] === '\r' || noComments[j] === '\n')) j++;
      if ((noComments[j] === '}' || noComments[j] === ']') && prev >= 0 && stripped[prev] !== '{' && stripped[prev] !== '[' && stripped[prev] !== ',') {
        i++;
        continue;
      }
    }
    stripped += ch;
    i++;
  }
  try {
    const parsed = JSON.parse(stripped);
    return object(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function validateOpenCodeConfigShape(doc, targetPath) {
  if (!object(doc)) {
    throw new InstallerError(`OpenCode configuration ${path.basename(targetPath)} must contain a JSON object. No changes were made.`);
  }
  if (doc.mcp !== undefined && !object(doc.mcp)) {
    throw new InstallerError(`OpenCode configuration ${path.basename(targetPath)} field "mcp" must be a JSON object. No changes were made.`);
  }
  if (doc.mcp?.servers !== undefined && !object(doc.mcp.servers)) {
    throw new InstallerError(`OpenCode configuration ${path.basename(targetPath)} field "mcp.servers" must be a JSON object. No changes were made.`);
  }
}

function openCodeBridgeEntry(doc) {
  const server = doc?.mcp?.servers?.[PLUGIN_NAME];
  return object(server) ? server : doc?.mcp?.[PLUGIN_NAME];
}

function preserveOpenCodeDisabled(parsed, serverEntry, inherited) {
  const current = openCodeBridgeEntry(parsed);
  const entry = current?.disabled !== undefined || current?.enabled !== undefined ? current : inherited;
  return entry?.disabled === true || entry?.enabled === false ? { ...serverEntry, disabled: true } : serverEntry;
}

function planOpenCodeConfig({ configDir, serverEntry }) {
  const jsonPath = path.join(configDir, 'opencode.json');
  const jsoncPath = path.join(configDir, 'opencode.jsonc');
  refuseLink(jsonPath);
  refuseLink(jsoncPath);
  const jsonRaw = readRawIfPresent(jsonPath);
  const jsoncRaw = readRawIfPresent(jsoncPath);

  if (jsonRaw === null && jsoncRaw === null) {
    const nextDoc = {
      $schema: OPENCODE_SCHEMA,
      mcp: { servers: { [PLUGIN_NAME]: serverEntry } },
    };
    return {
      mode: 'write',
      configPath: jsonPath,
      priorRaw: null,
      nextDoc,
      nextText: jsonText(nextDoc),
      manualSnippet: null,
      shadowedJsonPath: null,
      warnings: [],
    };
  }

  // In OpenCode v2, opencode.jsonc is loaded alongside and overrides opencode.json.
  // When both exist, always target opencode.jsonc so updates are never silently shadowed.
  const bothExist = jsonRaw !== null && jsoncRaw !== null;
  const inherited = bothExist ? openCodeBridgeEntry(tryParseJsoncObject(jsonRaw)) : undefined;
  const useJsonc = jsoncRaw !== null;
  const targetPath = useJsonc ? jsoncPath : jsonPath;
  const raw = useJsonc ? jsoncRaw : jsonRaw;
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    const parsedJsonc = tryParseJsoncObject(raw);
    if (parsedJsonc !== null) {
      validateOpenCodeConfigShape(parsedJsonc, targetPath);
      const effectiveEntry = preserveOpenCodeDisabled(parsedJsonc, serverEntry, inherited);
      return {
        mode: 'skip-jsonc',
        configPath: targetPath,
        priorRaw: raw,
        nextDoc: null,
        nextText: null,
        manualSnippet: opencodeManualSnippet(effectiveEntry),
        shadowedJsonPath: bothExist ? jsonPath : null,
        warnings: [],
      };
    }
    throw new InstallerError(`Cannot read valid JSON from ${path.basename(targetPath)}. No OpenCode configuration changes were made.`);
  }

  validateOpenCodeConfigShape(parsed, targetPath);

  const effectiveEntry = preserveOpenCodeDisabled(parsed, serverEntry, inherited);
  const nextDoc = structuredClone(parsed);
  const mcp = { ...(nextDoc.mcp ?? {}) };
  const servers = { ...(mcp.servers ?? {}) };
  // Migrate any legacy flat v1 mcp["multi-agent-bridge"] entry to v2 mcp.servers["multi-agent-bridge"]
  // while preserving all other v1 flat mcp.<other> and v2 mcp.servers.<other> entries.
  if (Object.hasOwn(mcp, PLUGIN_NAME)) delete mcp[PLUGIN_NAME];
  servers[PLUGIN_NAME] = effectiveEntry;
  mcp.servers = servers;
  nextDoc.mcp = mcp;

  const warnings = [];
  if (inherited !== undefined) {
    warnings.push(`Both opencode.json and opencode.jsonc exist; updated opencode.jsonc because OpenCode loads opencode.jsonc with higher precedence. Remove any stale "${PLUGIN_NAME}" entry from opencode.json to avoid confusion.`);
  }

  return {
    mode: 'write',
    configPath: targetPath,
    priorRaw: raw,
    nextDoc,
    nextText: jsonText(nextDoc),
    manualSnippet: null,
    shadowedJsonPath: null,
    warnings,
  };
}

function validateBridgeSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match || !/^name:\s*bridge\s*$/m.test(match[1]) || !/^description:\s*\S/m.test(match[1])) {
    throw new InstallerError('skills/bridge/SKILL.md must have valid frontmatter with name: bridge and description.');
  }
}

function prepareOpenCodeStage({ root, bundle, homeDir, env, baseEnv, build, liveUpgrade }) {
  const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
  const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
  const configDir = opencodeConfigDir(homeDir, env);
  const ocDestination = path.join(configDir, PLUGIN_NAME);
  const skillsDir = path.join(configDir, 'skills');
  const bridgeSkillDir = path.join(skillsDir, 'bridge');
  const skillPath = path.join(bridgeSkillDir, 'SKILL.md');
  const skillBackupDir = path.join(bridgeSkillDir, backupFolder);
  const configBackupDir = path.join(configDir, backupFolder);

  refuseOpenCodeConfigLinks(homeDir, configDir, env);
  for (const target of [ocDestination, skillsDir, bridgeSkillDir, skillPath, skillBackupDir, configBackupDir]) refuseLink(target);

  try {
    const stat = fs.lstatSync(configDir);
    if (!stat.isDirectory()) throw new InstallerError('OpenCode configuration path is not a directory.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const ocManifest = { ...bundle.manifest, version: bundle.manifest.version.split('+')[0] };
  const ocPortableMcp = structuredClone(bundle.mcp);
  ocPortableMcp.mcpServers[PLUGIN_NAME].env = {
    ...baseEnv,
    MULTI_AGENT_BRIDGE_INSTALL_ROOT: ocDestination,
    MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
  };
  const serverEntry = opencodeMcpServerEntry({
    mcpScriptPath: path.join(ocDestination, 'scripts', 'mcp.mjs'),
    env: ocPortableMcp.mcpServers[PLUGIN_NAME].env,
  });

  // Validate existing opencode.json / opencode.jsonc before modifying any files.
  planOpenCodeConfig({ configDir, serverEntry });

  const sources = opencodeCopiedFiles.map(relative => ({ relative, filename: checkedSource(root, relative) }));
  const skillSource = checkedSource(root, 'skills/bridge/SKILL.md');
  // OpenCode discovers this second copy outside the runtime that owns the linked docs.
  const skillContent = fs.readFileSync(skillSource, 'utf8').replaceAll('](../../', `](../../${PLUGIN_NAME}/`);
  validateBridgeSkillFrontmatter(skillContent);

  const configDirExisted = fs.existsSync(configDir);
  const skillsDirExisted = fs.existsSync(skillsDir);
  const bridgeSkillDirExisted = fs.existsSync(bridgeSkillDir);
  const skillBackupDirExisted = fs.existsSync(skillBackupDir);
  const configBackupDirExisted = fs.existsSync(configBackupDir);
  const priorSkill = readRawIfPresent(skillPath);

  if (!contained(configDir, ocDestination) || samePath(ocDestination, root) || (fs.existsSync(ocDestination) && contained(realpathCanonical(ocDestination), root))) {
    throw new InstallerError('The OpenCode staging destination must be separate from the source repository.');
  }

  const names = configDirExisted ? fs.readdirSync(configDir) : [], stagePrefix = `.${PLUGIN_NAME}.stage-`;
  const pendingStamps = new Set(names.filter(name => name.startsWith(stagePrefix) && backupSuffix.test(name.slice(stagePrefix.length)))
    .map(name => name.slice(stagePrefix.length, stagePrefix.length + 17)));
  const predecessor = names.filter(name => namedBackup(name) && pendingStamps.has(name.slice(`.${PLUGIN_NAME}.backup-`.length).slice(0, 17)))
    .sort().reverse().map(name => path.join(configDir, name)).find(file => opencodeStageKind(file));
  if (fs.existsSync(ocDestination)) {
    if (predecessor) throw new InstallerError(`An earlier OpenCode update did not finish cleanly: the stage installed before it remains in ${path.basename(predecessor)}. Move ${openCodeStageLabel} aside and restore ${path.basename(predecessor)} before retrying.`);
    if (!opencodeStageKind(ocDestination) && !isVacantDirectory(ocDestination)) throw new InstallerError('The OpenCode staging destination belongs to another directory or is not a verified installer stage. Preserve it elsewhere before installing.');
  } else if (predecessor) throw new InstallerError(`The installed OpenCode stage is missing, but its backup ${path.basename(predecessor)} remains. Inspect the backups and move the intended predecessor back to ${openCodeStageLabel} before retrying.`);

  const ocTemporary = path.join(configDir, `.${PLUGIN_NAME}.stage-${build}-${randomUUID()}`);
  if (!contained(configDir, ocTemporary)) throw new InstallerError('Invalid OpenCode staging path.');

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const checkConfigParent = () => refuseOpenCodeConfigLinks(homeDir, configDir, env);
  const inPlace = inPlacePublisher(ocTemporary, ocDestination, fileRetryOptions, checkConfigParent);
  let ocBackupDirectory = null, opencodeUnchangedStage, opencodeMatchesRuntimeFiles, opencodeExpectedFiles, preserveTemporary = false, inPlaceReplaced = false, stagingFailed = false;
  try {
    fs.mkdirSync(ocTemporary, { mode: 0o700 });
    restrictDirectory(ocTemporary);
    for (const { relative, filename } of sources) {
      const target = path.join(ocTemporary, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      copyPrivateFile(filename, target);
    }
    const stagedFiles = {
      'config/plugin-source.json': ocManifest,
      'config/mcp-source.json': ocPortableMcp,
      'package.json': { ...runtimePackageJson(bundle.packageJson), version: ocManifest.version },
    };
    for (const [relative, content] of Object.entries(stagedFiles)) {
      const target = path.join(ocTemporary, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writePrivateFile(target, jsonText(content));
    }
    fs.writeFileSync(path.join(ocTemporary, stageMarker), buildStageMarker(ocTemporary), { flag: 'wx', mode: 0o600 });
    ({ unchangedStage: opencodeUnchangedStage, matchesRuntimeFiles: opencodeMatchesRuntimeFiles, expectedFiles: opencodeExpectedFiles } = inPlace.capture(opencodeRuntimeFiles, opencodeStageKind));
    refuseOpenCodeConfigLinks(homeDir, configDir, env);
    if (fs.existsSync(ocDestination)) {
      if (isVacantDirectory(ocDestination)) {
        const vacantRemoval = removeVacantDirectory(ocDestination, {
          checkParent: checkConfigParent,
          timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
          enabled: liveUpgradeOptions.enabled,
        });
        if (vacantRemoval.changed) throw new InstallerError('The OpenCode staging destination changed before replacement.');
        if (!vacantRemoval.removed) {
          if (liveUpgradeOptions.enabled && (isSharingLockError(vacantRemoval.error, true) || (vacantRemoval.error?.code === 'ENOTEMPTY' && isVacantDirectory(ocDestination)))) {
            checkConfigParent();
            refuseLink(ocDestination);
            restrictDirectory(ocDestination);
            try {
              inPlace.publish();
            } catch (syncError) {
              const lockedPath = lockedRuntimeFile(syncError, ocDestination, opencodeRuntimeFiles);
              const detail = installerMessage(syncError);
              try {
                inPlace.remove();
              } catch (cleanupError) {
                preserveTemporary = true;
                throw new InstallerError(`Could not install ${lockedPath} in place while OpenCode is running (${detail}). Cleanup could not finish (${installerMessage(cleanupError)}). Inspect ${openCodeStageLabel} before retrying.`);
              }
              const cleanupNote = inPlace.hasStarted()
                ? `Partial installation in ${openCodeStageLabel} was removed.`
                : `No files were written to ${openCodeStageLabel}.`;
              throw new InstallerError(`Could not install ${lockedPath} in place while OpenCode is running (${detail}). ${cleanupNote} Fully quit OpenCode (TUI, Desktop, Web, and ACP), run \`opencode service stop\` (or stop any running bridge MCP server), then retry.`);
            }
            inPlaceReplaced = true;
          } else {
            throw wrapOpenCodeLockError(vacantRemoval.error ?? new InstallerError('Could not clear empty OpenCode staging directory.'));
          }
        }
      } else {
        if (!opencodeStageKind(ocDestination)) throw new InstallerError('The OpenCode staging destination changed before replacement.');
        ocBackupDirectory = path.join(configDir, `.${PLUGIN_NAME}.backup-${build}-${randomUUID()}`);
        if (!contained(configDir, ocBackupDirectory)) throw new InstallerError('Invalid OpenCode staging backup path.');
        let needInPlace = false;
        try {
          renameDirectoryWithRetry(ocDestination, ocBackupDirectory, {
            checkParent: checkConfigParent,
            timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
            enabled: liveUpgradeOptions.enabled,
          });
        } catch (error) {
          if (liveUpgradeOptions.enabled && isSharingLockError(error, true)) {
            needInPlace = true;
          } else {
            throw wrapOpenCodeLockError(error);
          }
        }
        if (needInPlace) {
          const snapshotRetryOptions = { ...fileRetryOptions, checkParent: checkConfigParent };
          try {
            snapshotDirectory(ocDestination, ocBackupDirectory, snapshotRetryOptions);
            if (!opencodeStageKind(ocBackupDirectory)) {
              throw new InstallerError('The OpenCode staging destination changed during backup snapshot.');
            }
          } catch (snapshotError) {
            try {
              if (fs.existsSync(ocBackupDirectory) && contained(configDir, ocBackupDirectory) && namedBackup(path.basename(ocBackupDirectory))) {
                retryOnSharingError(() => {
                  refuseLink(ocBackupDirectory);
                  fs.rmSync(ocBackupDirectory, { recursive: true, force: true });
                }, { ...snapshotRetryOptions, retryOnNotEmpty: true });
              }
            } catch { /* best-effort */ }
            ocBackupDirectory = null;
            throw snapshotError;
          }
          try {
            inPlace.publish(ocBackupDirectory);
          } catch (syncError) {
            const lockedPath = lockedRuntimeFile(syncError, ocDestination, opencodeRuntimeFiles);
            const detail = installerMessage(syncError);
            try {
              inPlace.restore(ocBackupDirectory);
            } catch (restoreError) {
              preserveTemporary = true;
              throw new InstallerError(`Could not update ${lockedPath} in place while OpenCode is running (${detail}). Rollback could not finish (${installerMessage(restoreError)}). Inspect ${openCodeStageLabel} and its preserved predecessor ${path.basename(ocBackupDirectory)} before retrying.`);
            }
            let cleanupError = null;
            try { inPlace.cleanup(); } catch (error) { cleanupError = error; }
            let discardError = null;
            try {
              if (contained(configDir, ocBackupDirectory) && namedBackup(path.basename(ocBackupDirectory))) {
                inPlace.discardRestoredBackup(ocBackupDirectory);
              }
            } catch (error) { discardError = error; }
            if (discardError && fs.existsSync(ocTemporary)) {
              preserveTemporary = true;
              const cleanupDetail = [cleanupError, discardError].filter(Boolean).map(installerMessage).join(' ');
              throw new InstallerError(`Could not update ${lockedPath} in place while OpenCode is running (${detail}). Previous installation in ${openCodeStageLabel} was restored, but rollback cleanup could not finish (${cleanupDetail}). Remove ${path.basename(ocTemporary)} and ${path.basename(ocBackupDirectory)} before retrying.`);
            }
            ocBackupDirectory = null;
            throw new InstallerError(`Could not update ${lockedPath} in place while OpenCode is running (${detail}). Previous installation in ${openCodeStageLabel} was restored. Fully quit OpenCode (TUI, Desktop, Web, and ACP), run \`opencode service stop\` (or stop any running bridge MCP server), then retry.`);
          }
          inPlaceReplaced = true;
        }
      }
    }
    if (!inPlaceReplaced) {
      try {
        renameDirectoryWithRetry(ocTemporary, ocDestination, { checkParent: checkConfigParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
      } catch (error) {
        const wrapped = wrapOpenCodeLockError(error);
        if (ocBackupDirectory) {
          try {
            if (fs.existsSync(ocDestination)) throw new InstallerError('the OpenCode installed path is occupied');
            renameDirectoryWithRetry(ocBackupDirectory, ocDestination, { checkParent: checkConfigParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
          } catch (restoreError) {
            preserveTemporary = true;
            throw new InstallerError(`${installerMessage(wrapped)} Rollback could not finish (${installerMessage(restoreError)}). Inspect ${openCodeStageLabel} and its preserved predecessor ${path.basename(ocBackupDirectory)} before retrying.`);
          }
        }
        throw wrapped;
      }
    }
  } catch (error) {
    stagingFailed = true;
    throw error;
  } finally {
    if (!preserveTemporary) {
      if (stagingFailed) {
        try { inPlace.cleanup(); } catch { /* do not mask the staging error */ }
      } else {
        inPlace.cleanup();
      }
    }
    if (stagingFailed && !configDirExisted) {
      try { fs.rmdirSync(configDir); } catch { /* Leave non-empty or lock-holding directory alone. */ }
    }
  }

  let skillBackup = null, skillPublished = false, skillStarted = false;
  let configPath = null, configBackup = null, configPublished = false;
  let priorConfigRaw = null, writtenConfigText = null;
  let configSkippedPath = null, configShadowedPath = null, manualConfigSnippet = null, configWarnings = [];

  const checkSkillParent = () => {
    checkConfigParent();
    verifyAncestorsNoLinks(configDir, path.relative(configDir, skillPath), { allowMissing: true });
  };
  const undoOcStage = () => {
    const { checkInstalled, removeMoved } = rollbackStageChecks({
      destination: ocDestination, temporary: ocTemporary, label: 'OpenCode stage',
      checkParent: checkConfigParent, unchangedStage: opencodeUnchangedStage, expectedFiles: opencodeExpectedFiles, fileRetryOptions,
    });
    const undoInPlace = () => {
      checkInstalled();
      if (!ocBackupDirectory) {
        inPlace.remove();
        if (!configDirExisted) {
          try { fs.rmdirSync(configDir); } catch { /* Leave non-empty or lock-holding directory alone. */ }
        }
        return;
      }
      if (!opencodeStageKind(ocBackupDirectory)) {
        throw new InstallerError(`The preserved OpenCode predecessor ${path.basename(ocBackupDirectory)} is no longer a verified installer stage.`);
      }
      retryOnSharingError(() => {
        refuseLink(ocTemporary);
        fs.mkdirSync(ocTemporary, { mode: 0o700 });
      }, { ...fileRetryOptions, checkParent: checkConfigParent });
      checkConfigParent();
      refuseLink(ocTemporary);
      restrictDirectory(ocTemporary);
      inPlace.restore(ocBackupDirectory);
      let cleanupError = null;
      if (fs.existsSync(ocTemporary)) {
        try { removeTemporaryStage(ocTemporary, { ...fileRetryOptions, checkParent: checkConfigParent }); } catch (error) { cleanupError = error; }
      }
      let discardError = null;
      if (contained(configDir, ocBackupDirectory) && namedBackup(path.basename(ocBackupDirectory))) {
        try { inPlace.discardRestoredBackup(ocBackupDirectory); } catch (error) { discardError = error; }
      }
      if (discardError && fs.existsSync(ocTemporary)) {
        const cleanupDetail = [cleanupError, discardError].filter(Boolean).map(installerMessage).join(' ');
        throw new InstallerError(`Previous installation in ${openCodeStageLabel} was restored, but rollback cleanup could not finish (${cleanupDetail}). Remove ${path.basename(ocTemporary)} and ${path.basename(ocBackupDirectory)} before retrying.`);
      }
    };
    if (inPlaceReplaced) {
      undoInPlace();
      return;
    }
    try {
      renameDirectoryWithRetry(ocDestination, ocTemporary, {
        checkParent: checkInstalled,
        timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
        enabled: liveUpgradeOptions.enabled,
      });
    } catch (error) {
      if (liveUpgradeOptions.enabled && isSharingLockError(error, true)) {
        undoInPlace();
        return;
      }
      throw wrapOpenCodeLockError(error);
    }
    try {
      if (ocBackupDirectory) renameDirectoryWithRetry(ocBackupDirectory, ocDestination, { checkParent: checkConfigParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
    } catch (e) {
      renameDirectoryWithRetry(ocTemporary, ocDestination, { checkParent: checkConfigParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
      throw e;
    }
    removeMoved();
    if (!configDirExisted) {
      try { fs.rmdirSync(configDir); } catch { /* Leave non-empty or lock-holding directory alone. */ }
    }
  };
  const undoSkill = () => {
    if (!skillStarted) return;
    checkSkillParent();
    if (skillPublished) {
      refuseLink(skillPath);
      const current = readRawIfPresent(skillPath);
      if (current !== priorSkill) {
        if (current === skillContent) {
          if (priorSkill === null) {
            retryOnSharingError(() => {
              refuseLink(skillPath);
              try { fs.unlinkSync(skillPath); }
              catch (e) { if (e.code !== 'ENOENT') throw e; }
            }, { ...fileRetryOptions, checkParent: checkSkillParent });
          } else {
            writeTextAtomic(skillPath, priorSkill, { expectedPrevious: current, label: 'OpenCode bridge skill', saveBackup: false, checkParent: checkSkillParent, retryOptions: fileRetryOptions });
          }
        } else if (current === null) {
          if (priorSkill !== null) throw new InstallerError('The prior OpenCode bridge skill was removed externally and could not be restored.');
        } else {
          throw new InstallerError('The OpenCode bridge skill changed externally and was preserved.');
        }
      }
    }
    if (!skillBackupDirExisted && skillBackup === null) removeInstallerBackupDirIfEmpty(skillBackupDir, { ...fileRetryOptions, checkParent: checkSkillParent });
    if (!bridgeSkillDirExisted) { try { fs.rmdirSync(bridgeSkillDir); } catch {} }
    if (!skillsDirExisted) { try { fs.rmdirSync(skillsDir); } catch {} }
  };
  const undoConfig = () => {
    if (!configPath) return;
    checkConfigParent();
    if (configPublished) {
      refuseLink(configPath);
      const current = readRawIfPresent(configPath);
      if (current !== priorConfigRaw) {
        if (current === writtenConfigText) {
          if (priorConfigRaw === null) {
            retryOnSharingError(() => {
              refuseLink(configPath);
              try { fs.unlinkSync(configPath); }
              catch (e) { if (e.code !== 'ENOENT') throw e; }
            }, { ...fileRetryOptions, checkParent: checkConfigParent });
          } else {
            writeTextAtomic(configPath, priorConfigRaw, { expectedPrevious: current, label: 'OpenCode configuration', saveBackup: false, checkParent: checkConfigParent, retryOptions: fileRetryOptions });
          }
        } else if (current === null) {
          if (priorConfigRaw !== null) throw new InstallerError('The prior OpenCode configuration was removed externally and could not be restored.');
        } else {
          throw new InstallerError('The OpenCode configuration changed externally and was preserved.');
        }
      }
    }
    if (!configBackupDirExisted && configBackup === null) removeInstallerBackupDirIfEmpty(configBackupDir, { ...fileRetryOptions, checkParent: checkConfigParent });
  };
  const undo = () => {
    const failures = [];
    for (const step of [undoConfig, undoSkill, undoOcStage]) { try { step(); } catch (error) { failures.push(error); } }
    combineRollbackErrors(failures);
  };

  try {
    checkSkillParent();
    skillStarted = true;
    skillBackup = writeTextAtomic(skillPath, skillContent, {
      checkParent: checkSkillParent,
      expectedPrevious: priorSkill,
      label: 'OpenCode bridge skill',
      onPublished: () => { skillPublished = true; },
      retryOptions: fileRetryOptions,
    });
    checkConfigParent();
    const liveConfig = planOpenCodeConfig({ configDir, serverEntry });
    configWarnings = liveConfig.warnings ?? [];
    if (liveConfig.mode === 'write') {
      configPath = liveConfig.configPath;
      priorConfigRaw = liveConfig.priorRaw;
      writtenConfigText = liveConfig.nextText;
      configBackup = writeTextAtomic(configPath, writtenConfigText, {
        checkParent: checkConfigParent,
        expectedPrevious: priorConfigRaw,
        label: 'OpenCode configuration',
        onPublished: () => { configPublished = true; },
        retryOptions: fileRetryOptions,
      });
    } else {
      configSkippedPath = liveConfig.configPath;
      configShadowedPath = liveConfig.shadowedJsonPath ?? null;
      manualConfigSnippet = liveConfig.manualSnippet;
    }
  } catch (error) {
    try { undo(); } catch (rollbackError) {
      throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${stageAndBackup(openCodeStageLabel, ocBackupDirectory)}, the OpenCode bridge skill, and the OpenCode configuration before retrying. ${installerMessage(rollbackError)}`);
    }
    throw error;
  }

  return {
    configDir,
    destination: ocDestination,
    backupDirectory: ocBackupDirectory,
    skillPath,
    skillBackup,
    configPath,
    configBackup,
    configSkippedPath,
    configShadowedPath,
    configWarnings,
    manualConfigSnippet,
    unchangedStage: opencodeUnchangedStage,
    matchesRuntimeFiles: opencodeMatchesRuntimeFiles,
    inPlaceReplaced,
    undo,
  };
}

function prepareAntigravityStage({ root, bundle, homeDir, stateDir, baseEnv, build, liveUpgrade }) {
  const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
  const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
  const geminiDir = path.resolve(homeDir, '.gemini');
  const configDir = antigravityConfigDir(homeDir);
  const agPluginsDir = path.join(configDir, 'plugins');
  const agDestination = path.join(agPluginsDir, PLUGIN_NAME);
  const sidecarsDir = path.join(configDir, 'sidecars');
  const sidecarDir = path.join(sidecarsDir, ANTIGRAVITY_SIDECAR_ID);
  const sidecarPath = path.join(sidecarDir, 'sidecar.json');
  const sidecarMarkerPath = path.join(sidecarDir, stageMarker);
  const sidecarBackupDir = path.join(sidecarDir, backupFolder);
  // Never read, write, or touch ~/.gemini/config/config.json or user_config.json.
  for (const target of [geminiDir, configDir, agPluginsDir, agDestination, sidecarsDir, sidecarDir, sidecarPath, sidecarMarkerPath, sidecarBackupDir]) refuseLink(target);
  for (const dirTarget of [geminiDir, configDir, agPluginsDir, sidecarsDir]) {
    try {
      const stat = fs.lstatSync(dirTarget);
      if (!stat.isDirectory()) throw new InstallerError('Antigravity configuration path is not a directory.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  assertSidecarDirectoryOwned(sidecarDir);
  const geminiDirExisted = fs.existsSync(geminiDir);
  const configDirExisted = fs.existsSync(configDir);
  const agPluginsDirExisted = fs.existsSync(agPluginsDir);
  const sidecarsDirExisted = fs.existsSync(sidecarsDir);
  const sidecarDirExisted = fs.existsSync(sidecarDir);
  const sidecarBackupDirExisted = fs.existsSync(sidecarBackupDir);
  const priorSidecar = readRawIfPresent(sidecarPath);
  const priorSidecarMarker = readRawIfPresent(sidecarMarkerPath);
  const sources = antigravityCopiedFiles.map(relative => ({ relative, filename: checkedSource(root, relative) }));
  const readmeSource = checkedSource(root, 'README.md');
  if (!contained(agPluginsDir, agDestination) || samePath(agDestination, root) || (fs.existsSync(agDestination) && contained(realpathCanonical(agDestination), root))) {
    throw new InstallerError('The Antigravity staging destination must be separate from the source repository.');
  }
  const stagePrefix = `.${PLUGIN_NAME}.stage-`;
  const pendingStamps = new Set();
  const candidateBackups = [];
  for (const dir of [configDir, agPluginsDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(stagePrefix) && backupSuffix.test(name.slice(stagePrefix.length))) {
        pendingStamps.add(name.slice(stagePrefix.length, stagePrefix.length + 17));
      }
      if (namedBackup(name)) candidateBackups.push({ name, full: path.join(dir, name) });
    }
  }
  const predecessor = candidateBackups
    .filter(({ name }) => pendingStamps.has(name.slice(`.${PLUGIN_NAME}.backup-`.length).slice(0, 17)))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .map(({ full }) => full)
    .find(file => antigravityStageKind(file));
  if (fs.existsSync(agDestination)) {
    if (predecessor) throw new InstallerError(`An earlier Antigravity update did not finish cleanly: the stage installed before it remains in ${path.basename(predecessor)}. Move ${antigravityStageLabel} aside and restore ${path.basename(predecessor)} before retrying.`);
    if (!antigravityStageKind(agDestination) && !isVacantDirectory(agDestination)) throw new InstallerError('The Antigravity staging destination belongs to another directory or is not a verified installer stage. Preserve it elsewhere before installing.');
  } else if (predecessor) throw new InstallerError(`The installed Antigravity stage is missing, but its backup ${path.basename(predecessor)} remains. Inspect the backups and move the intended predecessor back to ${antigravityStageLabel} before retrying.`);
  const cleanupEmptyAgDirs = () => {
    if (!sidecarDirExisted) { try { fs.rmdirSync(sidecarDir); } catch {} }
    if (!sidecarsDirExisted) { try { fs.rmdirSync(sidecarsDir); } catch {} }
    if (!agPluginsDirExisted) { try { fs.rmdirSync(agPluginsDir); } catch {} }
    if (!configDirExisted) { try { fs.rmdirSync(configDir); } catch {} }
    if (!geminiDirExisted) { try { fs.rmdirSync(geminiDir); } catch {} }
  };
  fs.mkdirSync(agPluginsDir, { recursive: true, mode: 0o700 });
  // Stage and back up as siblings under ~/.gemini/config/ rather than inside watched ~/.gemini/config/plugins/.
  const agTemporary = path.join(configDir, `.${PLUGIN_NAME}.stage-${build}-${randomUUID()}`);
  if (!contained(configDir, agTemporary)) {
    cleanupEmptyAgDirs();
    throw new InstallerError('Invalid Antigravity staging path.');
  }
  const checkStageParent = () => verifyAncestorsNoLinks(geminiDir, path.relative(geminiDir, agDestination));
  const inPlace = inPlacePublisher(agTemporary, agDestination, fileRetryOptions, checkStageParent);
  let agBackupDirectory = null, antigravityUnchangedStage, antigravityMatchesRuntimeFiles, antigravityExpectedFiles, preserveTemporary = false, inPlaceReplaced = false, stagingFailed = false;
  const agManifest = { ...bundle.manifest, version: bundle.manifest.version.split('+')[0] };
  const agPortableMcp = structuredClone(bundle.mcp);
  agPortableMcp.mcpServers[PLUGIN_NAME].env = {
    ...baseEnv,
    MULTI_AGENT_BRIDGE_INSTALL_ROOT: agDestination,
    MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
  };
  const agGenerated = antigravityPluginFiles(agManifest, agPortableMcp, { stateDir, installRoot: agDestination });
  try {
    fs.mkdirSync(agTemporary, { mode: 0o700 });
    restrictDirectory(agTemporary);
    for (const { relative, filename } of sources) {
      const target = path.join(agTemporary, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      copyPrivateFile(filename, target);
    }
    writePrivateFile(path.join(agTemporary, 'README.md'), antigravityOverviewReadme(fs.readFileSync(readmeSource, 'utf8')));
    const stagedFiles = {
      ...agGenerated,
      'config/plugin-source.json': agManifest,
      'config/mcp-source.json': agPortableMcp,
      'package.json': { ...runtimePackageJson(bundle.packageJson), version: agManifest.version },
    };
    for (const [relative, content] of Object.entries(stagedFiles)) {
      const target = path.join(agTemporary, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writePrivateFile(target, jsonText(content));
    }
    fs.writeFileSync(path.join(agTemporary, stageMarker), buildStageMarker(agTemporary), { flag: 'wx', mode: 0o600 });
    ({ unchangedStage: antigravityUnchangedStage, matchesRuntimeFiles: antigravityMatchesRuntimeFiles, expectedFiles: antigravityExpectedFiles } = inPlace.capture(antigravityRuntimeFiles, antigravityStageKind));
    verifyAncestorsNoLinks(geminiDir, path.relative(geminiDir, agDestination));
    if (fs.existsSync(agDestination)) {
      if (isVacantDirectory(agDestination)) {
        const vacantRemoval = removeVacantDirectory(agDestination, {
          checkParent: checkStageParent,
          timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
          enabled: liveUpgradeOptions.enabled,
        });
        if (vacantRemoval.changed) throw new InstallerError('The Antigravity staging destination changed before replacement.');
        if (!vacantRemoval.removed) {
          if (liveUpgradeOptions.enabled && (isSharingLockError(vacantRemoval.error, true) || (vacantRemoval.error?.code === 'ENOTEMPTY' && isVacantDirectory(agDestination)))) {
            checkStageParent();
            refuseLink(agDestination);
            restrictDirectory(agDestination);
            try {
              inPlace.publish();
            } catch (syncError) {
              const lockedPath = lockedRuntimeFile(syncError, agDestination, antigravityRuntimeFiles);
              const detail = installerMessage(syncError);
              try {
                inPlace.remove();
              } catch (cleanupError) {
                preserveTemporary = true;
                throw new InstallerError(`Could not install ${lockedPath} in place while Antigravity is running (${detail}). Cleanup could not finish (${installerMessage(cleanupError)}). Inspect ${antigravityStageLabel} before retrying.`);
              }
              const cleanupNote = inPlace.hasStarted()
                ? `Partial installation in ${antigravityStageLabel} was removed.`
                : `No files were written to ${antigravityStageLabel}.`;
              throw new InstallerError(`Could not install ${lockedPath} in place while Antigravity is running (${detail}). ${cleanupNote} Fully quit Antigravity (App, IDE, and any agy CLI sessions) and stop any running antigravity-host.mjs process, then retry.`);
            }
            inPlaceReplaced = true;
          } else if (process.platform === 'win32' && SHARING_ERROR_CODES.has(vacantRemoval.error?.code)) {
            throw new InstallerError(`Could not replace ${antigravityStageLabel} because it is in use (${vacantRemoval.error.code}). Fully quit Antigravity (App, IDE, and any agy CLI sessions) and stop any running antigravity-host.mjs process, then retry.`);
          } else {
            throw vacantRemoval.error ?? new InstallerError('Could not clear empty Antigravity staging directory.');
          }
        }
      } else {
        if (!antigravityStageKind(agDestination)) throw new InstallerError('The Antigravity staging destination changed before replacement.');
        agBackupDirectory = path.join(configDir, `.${PLUGIN_NAME}.backup-${build}-${randomUUID()}`);
        if (!contained(configDir, agBackupDirectory)) throw new InstallerError('Invalid Antigravity staging backup path.');
        let needInPlace = false;
        try {
          renameDirectoryWithRetry(agDestination, agBackupDirectory, {
            checkParent: checkStageParent,
            timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
            enabled: liveUpgradeOptions.enabled,
          });
        } catch (error) {
          if (liveUpgradeOptions.enabled && isSharingLockError(error, true)) {
            needInPlace = true;
          } else if (process.platform === 'win32' && SHARING_ERROR_CODES.has(error?.code)) {
            throw new InstallerError(`Could not replace ${antigravityStageLabel} because it is in use (${error.code}). Fully quit Antigravity (App, IDE, and any agy CLI sessions) and stop any running antigravity-host.mjs process, then retry.`);
          } else {
            throw error;
          }
        }
        if (needInPlace) {
          const snapshotRetryOptions = { ...fileRetryOptions, checkParent: checkStageParent };
          try {
            snapshotDirectory(agDestination, agBackupDirectory, snapshotRetryOptions);
            if (!antigravityStageKind(agBackupDirectory)) {
              throw new InstallerError('The Antigravity staging destination changed during backup snapshot.');
            }
          } catch (snapshotError) {
            try {
              if (fs.existsSync(agBackupDirectory) && contained(configDir, agBackupDirectory) && namedBackup(path.basename(agBackupDirectory))) {
                retryOnSharingError(() => {
                  refuseLink(agBackupDirectory);
                  fs.rmSync(agBackupDirectory, { recursive: true, force: true });
                }, { ...snapshotRetryOptions, retryOnNotEmpty: true });
              }
            } catch { /* best-effort */ }
            agBackupDirectory = null;
            throw snapshotError;
          }
          try {
            inPlace.publish(agBackupDirectory);
          } catch (syncError) {
            const lockedPath = lockedRuntimeFile(syncError, agDestination, antigravityRuntimeFiles);
            const detail = installerMessage(syncError);
            try {
              inPlace.restore(agBackupDirectory);
            } catch (restoreError) {
              preserveTemporary = true;
              throw new InstallerError(`Could not update ${lockedPath} in place while Antigravity is running (${detail}). Rollback could not finish (${installerMessage(restoreError)}). Inspect ${antigravityStageLabel} and its preserved predecessor ${path.basename(agBackupDirectory)} before retrying.`);
            }
            let cleanupError = null;
            try { inPlace.cleanup(); } catch (error) { cleanupError = error; }
            let discardError = null;
            try {
              if (contained(configDir, agBackupDirectory) && namedBackup(path.basename(agBackupDirectory))) {
                inPlace.discardRestoredBackup(agBackupDirectory);
              }
            } catch (error) { discardError = error; }
            if (discardError && fs.existsSync(agTemporary)) {
              preserveTemporary = true;
              const cleanupDetail = [cleanupError, discardError].filter(Boolean).map(installerMessage).join(' ');
              throw new InstallerError(`Could not update ${lockedPath} in place while Antigravity is running (${detail}). Previous installation in ${antigravityStageLabel} was restored, but rollback cleanup could not finish (${cleanupDetail}). Remove ${path.basename(agTemporary)} and ${path.basename(agBackupDirectory)} before retrying.`);
            }
            agBackupDirectory = null;
            throw new InstallerError(`Could not update ${lockedPath} in place while Antigravity is running (${detail}). Previous installation in ${antigravityStageLabel} was restored. Fully quit Antigravity (App, IDE, and any agy CLI sessions) and stop any running antigravity-host.mjs process, then retry.`);
          }
          inPlaceReplaced = true;
        }
      }
    }
    if (!inPlaceReplaced) {
      try {
        renameDirectoryWithRetry(agTemporary, agDestination, { checkParent: checkStageParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
      } catch (error) {
        if (agBackupDirectory) {
          try {
            if (fs.existsSync(agDestination)) throw new InstallerError('the Antigravity installed path is occupied');
            renameDirectoryWithRetry(agBackupDirectory, agDestination, { checkParent: checkStageParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
          } catch (restoreError) {
            preserveTemporary = true;
            throw new InstallerError(`${installerMessage(error)} Rollback could not finish (${installerMessage(restoreError)}). Inspect ${antigravityStageLabel} and its preserved predecessor ${path.basename(agBackupDirectory)} before retrying.`);
          }
        }
        throw error;
      }
    }
  } catch (error) {
    stagingFailed = true;
    throw error;
  } finally {
    if (!preserveTemporary) {
      if (stagingFailed) {
        try { inPlace.cleanup(); } catch { /* do not mask the staging error */ }
      } else {
        inPlace.cleanup();
      }
    }
    if (stagingFailed) cleanupEmptyAgDirs();
  }
  let sidecarBackup = null, sidecarPublished = false, sidecarStarted = false, sidecarMarkerCreated = false, sidecarText = null;
  const checkSidecarParent = () => verifyAncestorsNoLinks(geminiDir, path.relative(geminiDir, sidecarPath), { allowMissing: true });
  const undoAgStage = () => {
    const { checkInstalled, removeMoved } = rollbackStageChecks({
      destination: agDestination, temporary: agTemporary, label: 'Antigravity stage',
      checkParent: checkStageParent, unchangedStage: antigravityUnchangedStage, expectedFiles: antigravityExpectedFiles, fileRetryOptions,
    });
    const undoInPlace = () => {
      checkInstalled();
      if (!agBackupDirectory) {
        inPlace.remove();
        if (!agPluginsDirExisted) { try { fs.rmdirSync(agPluginsDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
        if (!configDirExisted) { try { fs.rmdirSync(configDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
        if (!geminiDirExisted) { try { fs.rmdirSync(geminiDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
        return;
      }
      if (!antigravityStageKind(agBackupDirectory)) {
        throw new InstallerError(`The preserved Antigravity predecessor ${path.basename(agBackupDirectory)} is no longer a verified installer stage.`);
      }
      retryOnSharingError(() => {
        refuseLink(agTemporary);
        fs.mkdirSync(agTemporary, { mode: 0o700 });
      }, { ...fileRetryOptions, checkParent: checkStageParent });
      checkStageParent();
      refuseLink(agTemporary);
      restrictDirectory(agTemporary);
      inPlace.restore(agBackupDirectory);
      let cleanupError = null;
      if (fs.existsSync(agTemporary)) {
        try { removeTemporaryStage(agTemporary, { ...fileRetryOptions, checkParent: checkStageParent }); } catch (error) { cleanupError = error; }
      }
      let discardError = null;
      if (contained(configDir, agBackupDirectory) && namedBackup(path.basename(agBackupDirectory))) {
        try { inPlace.discardRestoredBackup(agBackupDirectory); } catch (error) { discardError = error; }
      }
      if (discardError && fs.existsSync(agTemporary)) {
        const cleanupDetail = [cleanupError, discardError].filter(Boolean).map(installerMessage).join(' ');
        throw new InstallerError(`Previous installation in ${antigravityStageLabel} was restored, but rollback cleanup could not finish (${cleanupDetail}). Remove ${path.basename(agTemporary)} and ${path.basename(agBackupDirectory)} before retrying.`);
      }
    };
    if (inPlaceReplaced) {
      undoInPlace();
      return;
    }
    try {
      renameDirectoryWithRetry(agDestination, agTemporary, {
        checkParent: checkInstalled,
        timeoutMs: liveUpgradeOptions.enabled ? liveUpgradeOptions.dirTimeoutMs : 5000,
        enabled: liveUpgradeOptions.enabled,
      });
    } catch (error) {
      if (liveUpgradeOptions.enabled && isSharingLockError(error, true)) {
        undoInPlace();
        return;
      }
      throw error;
    }
    try {
      if (agBackupDirectory) renameDirectoryWithRetry(agBackupDirectory, agDestination, { checkParent: checkStageParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
    } catch (e) {
      renameDirectoryWithRetry(agTemporary, agDestination, { checkParent: checkStageParent, timeoutMs: 5000, enabled: liveUpgradeOptions.enabled });
      throw e;
    }
    removeMoved();
    if (!agPluginsDirExisted) { try { fs.rmdirSync(agPluginsDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
    if (!configDirExisted) { try { fs.rmdirSync(configDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
    if (!geminiDirExisted) { try { fs.rmdirSync(geminiDir); } catch { /* Leave non-empty or lock-holding directory alone. */ } }
  };
  const undoSidecar = () => {
    if (!sidecarStarted) return;
    checkSidecarParent();
    if (sidecarPublished) {
      refuseLink(sidecarPath);
      const current = readRawIfPresent(sidecarPath);
      if (current !== priorSidecar) {
        if (current === sidecarText) {
          if (priorSidecar === null) {
            retryOnSharingError(() => {
              refuseLink(sidecarPath);
              try { fs.unlinkSync(sidecarPath); }
              catch (e) { if (e.code !== 'ENOENT') throw e; }
            }, { ...fileRetryOptions, checkParent: checkSidecarParent });
          } else {
            writeTextAtomic(sidecarPath, priorSidecar, { expectedPrevious: current, label: 'Antigravity sidecar configuration', saveBackup: false, checkParent: checkSidecarParent, retryOptions: fileRetryOptions });
          }
        } else if (current === null) {
          if (priorSidecar !== null) throw new InstallerError('The prior Antigravity sidecar configuration was removed externally and could not be restored.');
        } else {
          throw new InstallerError('The Antigravity sidecar configuration changed externally and was preserved.');
        }
      }
    }
    if (!sidecarBackupDirExisted && sidecarBackup === null) {
      removeInstallerBackupDirIfEmpty(sidecarBackupDir, { ...fileRetryOptions, checkParent: checkSidecarParent });
    }
    if (sidecarMarkerCreated && priorSidecarMarker === null) {
      refuseLink(sidecarDir);
      const entries = fs.existsSync(sidecarDir) && fs.lstatSync(sidecarDir).isDirectory()
        ? fs.readdirSync(sidecarDir)
        : [];
      if (entries.length === 0 || (entries.length === 1 && entries[0] === stageMarker)) {
        refuseLink(sidecarMarkerPath);
        if (readRawIfPresent(sidecarMarkerPath) === markerText) {
          retryOnSharingError(() => {
            refuseLink(sidecarMarkerPath);
            try { fs.unlinkSync(sidecarMarkerPath); }
            catch (e) { if (e.code !== 'ENOENT') throw e; }
          }, { ...fileRetryOptions, checkParent: checkSidecarParent });
        }
      }
    }
    if (!sidecarDirExisted) {
      try { fs.rmdirSync(sidecarDir); } catch { /* Leave non-empty or already removed directory alone. */ }
    }
    if (!sidecarsDirExisted) {
      try { fs.rmdirSync(sidecarsDir); } catch { /* Leave non-empty or already removed directory alone. */ }
    }
  };
  const undo = () => {
    const failures = [];
    for (const step of [undoSidecar, undoAgStage]) { try { step(); } catch (error) { failures.push(error); } }
    combineRollbackErrors(failures);
  };
  try {
    const sidecarConfig = antigravitySidecarConfig({ installRoot: agDestination });
    sidecarText = jsonText(sidecarConfig);
    checkSidecarParent();
    assertSidecarDirectoryOwned(sidecarDir);
    if (readRawIfPresent(sidecarMarkerPath) !== priorSidecarMarker) throw new InstallerError('The Antigravity sidecar directory changed during installation.');
    sidecarStarted = true;
    fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
    checkSidecarParent();
    refuseLink(sidecarMarkerPath);
    if (priorSidecarMarker === null) {
      try {
        fs.writeFileSync(sidecarMarkerPath, markerText, { flag: 'wx', mode: 0o600 });
      } catch (markerError) {
        if (markerError?.code !== 'EEXIST') {
          try {
            const cleanupRetryOptions = {
              ...fileRetryOptions,
              timeoutMs: Math.min(fileRetryOptions.timeoutMs ?? 3000, 500),
              checkParent: checkSidecarParent,
            };
            retryOnSharingError(() => {
              refuseLink(sidecarMarkerPath);
              try { fs.unlinkSync(sidecarMarkerPath); }
              catch (e) { if (e.code !== 'ENOENT') throw e; }
            }, cleanupRetryOptions);
          } catch { /* best-effort cleanup of partial marker */ }
        }
        throw markerError;
      }
      sidecarMarkerCreated = true;
    }
    sidecarBackup = writeJsonAtomic(sidecarPath, sidecarConfig, {
      checkParent: checkSidecarParent,
      expectedPrevious: priorSidecar,
      label: 'Antigravity sidecar configuration',
      onPublished: () => { sidecarPublished = true; },
      retryOptions: fileRetryOptions,
    });
  } catch (error) {
    try { undo(); } catch (rollbackError) {
      throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${stageAndBackup(antigravityStageLabel, agBackupDirectory)} and the Antigravity sidecar configuration before retrying. ${installerMessage(rollbackError)}`);
    }
    throw error;
  }
  return {
    destination: agDestination,
    backupDirectory: agBackupDirectory,
    sidecarPath,
    sidecarBackup,
    unchangedStage: antigravityUnchangedStage,
    matchesRuntimeFiles: antigravityMatchesRuntimeFiles,
    inPlaceReplaced,
    undo,
  };
}

function resolveInstallEnv({ bundle, homeDir, env, log = () => {} }) {
  let sshAlias;
  const sshEntry = readEnvPresence(env, 'MULTI_AGENT_BRIDGE_SSH_HOST', process.platform);
  if (sshEntry.present) {
    try { sshAlias = validateSshHostAlias(sshEntry.value); }
    catch { throw new InstallerError('MULTI_AGENT_BRIDGE_SSH_HOST must be an SSH host alias without options or shell characters.'); }
  }
  const supplied = bundle.mcp.mcpServers[PLUGIN_NAME].env;
  // Installer output carries the previous profile's pins. Do not transplant them into a second profile.
  const rawSourceConfig = bundle.native && supplied?.MULTI_AGENT_BRIDGE_INSTALL_ROOT ? {} : { ...(supplied ?? {}) };
  delete rawSourceConfig.MULTI_AGENT_BRIDGE_CLIENT;
  const sourceConfig = rawSourceConfig;
  const stateEnv = { ...sourceConfig, ...env };
  const configuredStateDir = readValidatedPathEnv(stateEnv, 'MULTI_AGENT_BRIDGE_STATE_DIR');
  if (process.platform === 'win32') {
    for (const key of Object.keys(stateEnv)) {
      if (key.toUpperCase() === 'MULTI_AGENT_BRIDGE_STATE_DIR') delete stateEnv[key];
    }
  } else {
    delete stateEnv.MULTI_AGENT_BRIDGE_STATE_DIR;
  }
  if (configuredStateDir) stateEnv.MULTI_AGENT_BRIDGE_STATE_DIR = configuredStateDir;
  const stateDir = path.resolve(defaultStateDir({ homeDir, env: stateEnv, log }));
  const baseEnv = { ...sourceConfig, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir };
  if (sshAlias !== undefined) baseEnv.MULTI_AGENT_BRIDGE_SSH_HOST = sshAlias;
  if (baseEnv.MULTI_AGENT_BRIDGE_SSH_HOST !== undefined) {
    try { baseEnv.MULTI_AGENT_BRIDGE_SSH_HOST = validateSshHostAlias(baseEnv.MULTI_AGENT_BRIDGE_SSH_HOST); }
    catch { throw new InstallerError('MULTI_AGENT_BRIDGE_SSH_HOST must be an SSH host alias without options or shell characters.'); }
  }
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MULTI_AGENT_BRIDGE_REGISTRY_DIR']) {
    const validated = readValidatedPathEnv(env, key);
    if (validated) baseEnv[key] = path.resolve(validated);
  }
  readValidatedPathEnv(env, 'XDG_CONFIG_HOME');
  for (const key of [
    'MULTI_AGENT_BRIDGE_CODEX_BIN', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
    'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', 'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
  ]) {
    const raw = readEnv(env, key, process.platform);
    const openCode = key.startsWith('MULTI_AGENT_BRIDGE_OPENCODE_');
    const candidate = openCode ? raw.trim() || baseEnv[key]?.trim() : raw || baseEnv[key];
    if (/[\r\n\0]/.test(raw) || (candidate && (!isLocalAbsolutePath(candidate) ||
        /^[\\/]{2}/.test(candidate) || (process.platform === 'win32' && /^\\\\/.test(path.resolve(candidate))) ||
        candidate.includes('${') || /[\r\n\0]/.test(candidate)))) {
      throw new InstallerError(`Invalid ${key}: must be a local absolute path.`);
    }
    if (candidate) {
      if (key === 'MULTI_AGENT_BRIDGE_CODEX_BIN' && process.platform === 'win32' && !/\.exe$/i.test(candidate)) {
        throw new InstallerError('MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex .exe, not a .cmd/.bat shim or script.');
      }
      baseEnv[key] = openCode ? path.resolve(candidate) : candidate;
    }
  }
  if (readEnv(env, 'MULTI_AGENT_BRIDGE_DAEMON', process.platform) === 'off') baseEnv.MULTI_AGENT_BRIDGE_DAEMON = 'off';
  if (readEnv(env, 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST', process.platform) === 'off') baseEnv.MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST = 'off';
  const openCodeUrl = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', process.platform);
  if (openCodeUrl !== '') {
    try { baseEnv.MULTI_AGENT_BRIDGE_OPENCODE_URL = validateLoopbackUrl(openCodeUrl); }
    catch { throw new InstallerError('MULTI_AGENT_BRIDGE_OPENCODE_URL must be a loopback http:// URL with an explicit port and no credentials or path.'); }
  }
  const openCodeUser = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', process.platform);
  if (openCodeUser !== '') {
    if (!openCodeUser.trim() || /[:\r\n\0]/.test(openCodeUser) || openCodeUser.includes('${')) {
      throw new InstallerError('Invalid MULTI_AGENT_BRIDGE_OPENCODE_USERNAME value.');
    }
    baseEnv.MULTI_AGENT_BRIDGE_OPENCODE_USERNAME = openCodeUser;
  }
  const rawLog = readEnv(env, 'MULTI_AGENT_BRIDGE_LOG', process.platform);
  if (rawLog !== '') {
    const trimmed = rawLog.trim();
    if (/[\r\n\0]/.test(rawLog) || !LOG_CONFIG_PATTERN.test(trimmed)) {
      throw new InstallerError('MULTI_AGENT_BRIDGE_LOG must be off, error, warn, info, or debug (optionally with ,stderr).');
    }
    baseEnv.MULTI_AGENT_BRIDGE_LOG = trimmed.toLowerCase();
  }
  if (stateDir.includes('${') || Object.values(baseEnv).some(value => typeof value !== 'string' || value.includes('${'))) {
    throw new InstallerError('Invalid local MCP environment: only supported nonsecret bridge configuration may be supplied as literals.');
  }
  return { stateDir, baseEnv };
}

/** Prepare local files only. This function never runs an application command. */
export function prepareInstallation({ sourceRoot = projectRoot, homeDir = os.homedir(), env = process.env, codex = true, claude = true, antigravity = false, opencode = false, log = console.log, liveUpgrade } = {}) {
  checkEnvironment(env);
  if (!codex && !claude && !antigravity && !opencode) throw new InstallerError('Select Claude, Codex, Antigravity, OpenCode, or --all.');
  const root = realpathCanonical(sourceRoot);
  const bundle = checkManifests(root, { checkNative: false, allowConfiguredSource: true });
  const { stateDir, baseEnv } = resolveInstallEnv({ bundle, homeDir, env, log });
  const publisherName = bundle.manifest.author?.name;
  if (typeof publisherName !== 'string' || !publisherName.trim()) {
    throw new InstallerError('The plugin manifest must declare the actual publisher name before installation.');
  }
  const build = timestamp();

  const hasPrimary = Boolean(codex || claude);
  let destination = null, marketplacePath = null, marketplace = null, backupDirectory = null, marketplaceBackup = null, unchangedStage = null;
  let undoPrimary = () => {};

  if (hasPrimary) {
    const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
    const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
    const pluginsDir = path.resolve(homeDir, 'plugins');
    destination = path.join(pluginsDir, PLUGIN_NAME);
    const agentsDir = path.resolve(homeDir, '.agents');
    const agentsPluginsDir = path.join(agentsDir, 'plugins');
    const checkAgentsParent = () => {
      refuseLink(agentsDir);
      refuseLink(agentsPluginsDir);
    };
    marketplacePath = path.join(agentsPluginsDir, 'marketplace.json');
    if (codex) {
      checkAgentsParent();
      refuseLink(marketplacePath);
    }
    if (claude) {
      refuseLink(claudeConfigDir(homeDir, env));
    }
    marketplace = codex ? codexMarketplacePlan(marketplacePath) : null;
    const portableMcp = structuredClone(bundle.mcp);
    const portableServer = portableMcp.mcpServers[PLUGIN_NAME];
    // Preserve the shared home-profile state despite application-specific MSIX
    // environments. Regenerate both native adapters from this pinned source.
    portableServer.env = { ...baseEnv, MULTI_AGENT_BRIDGE_INSTALL_ROOT: destination };
    const generated = new Set(['package.json', ...Object.keys(bundle.files)]);
    const sources = COMMON_RUNTIME_FILES.filter(relative => !generated.has(relative)).map(relative => ({ relative, filename: checkedSource(root, relative) }));
    refuseLink(pluginsDir);
    refuseLink(destination);
    fs.mkdirSync(pluginsDir, { recursive: true });
    if (!contained(pluginsDir, destination) || samePath(destination, root) || (fs.existsSync(destination) && contained(realpathCanonical(destination), root))) {
      throw new InstallerError('The staging destination must be separate from the source repository.');
    }
    // An interrupted swap or rollback leaves its prepared stage next to the moved predecessor. A backup alone can also
    // be left after a deliberate uninstall; the two swap names carry the same build stamp.
    const names = fs.readdirSync(pluginsDir), stagePrefix = `.${PLUGIN_NAME}.stage-`;
    const pendingStamps = new Set(names.filter(name => name.startsWith(stagePrefix) && backupSuffix.test(name.slice(stagePrefix.length)))
      .map(name => name.slice(stagePrefix.length, stagePrefix.length + 17)));
    const predecessor = names.filter(name => namedBackup(name) && pendingStamps.has(name.slice(`.${PLUGIN_NAME}.backup-`.length).slice(0, 17)))
      .sort().reverse().map(name => path.join(pluginsDir, name)).find(file => stageKind(file));
    if (fs.existsSync(destination)) {
      if (!stageKind(destination)) throw new InstallerError('The staging destination belongs to another directory or is not a verified installer stage. Preserve it elsewhere before installing.');
      // A rollback that stopped while it served an older retained build from the installed path leaves that build there.
      // Name a backup folder this installer recognizes, so the cache fence still finds the build a client may run (R4C02).
      if (predecessor) throw new InstallerError(`An earlier update stopped during its rollback: the stage installed before it remains in ~/plugins/${path.basename(predecessor)}, and ${primaryStageLabel} may hold an older build that a client still runs. Move ${primaryStageLabel} to ~/plugins/.${PLUGIN_NAME}.backup-${timestamp()}-${randomUUID()}, where this installer recognizes it as a retained stage, then move ~/plugins/${path.basename(predecessor)} back to ${primaryStageLabel} and retry.`);
    } else if (predecessor) throw new InstallerError(`The installed stage is missing, but its backup ${path.basename(predecessor)} remains. An earlier update may have been interrupted. Inspect the backups and move the intended predecessor back to ${primaryStageLabel} before retrying.`);
    const temporary = path.join(pluginsDir, `.${PLUGIN_NAME}.stage-${build}-${randomUUID()}`);
    let preserveTemporary = false, stagingFailed = false;
    try {
      fs.mkdirSync(temporary, { mode: 0o700 });
      restrictDirectory(temporary);
      fs.writeFileSync(path.join(temporary, stageMarker), markerText, { flag: 'wx', mode: 0o600 });
      for (const { relative, filename } of sources) {
        const target = path.join(temporary, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        copyPrivateFile(filename, target);
      }
      const manifest = { ...bundle.manifest, version: `${bundle.manifest.version.split('+')[0]}+codex.${build}` };
      const stagedFiles = {
        'config/plugin-source.json': manifest,
        'config/mcp-source.json': portableMcp,
        ...compatibilityFiles(manifest, portableMcp),
        'package.json': { ...runtimePackageJson(bundle.packageJson), version: manifest.version },
      };
      for (const [relative, content] of Object.entries(stagedFiles)) {
        const target = path.join(temporary, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        writePrivateFile(target, jsonText(content));
      }
      writePrivateFile(path.join(temporary, '.claude-plugin', 'marketplace.json'), jsonText({
        name: CLAUDE_MARKETPLACE,
        owner: { name: publisherName },
        plugins: [{ name: PLUGIN_NAME, source: './', description: bundle.manifest.description }],
      }));
      unchangedStage = stageComparator(temporary, manifest.version);
      const checkPluginsParent = () => refuseLink(pluginsDir);
      if (fs.existsSync(destination)) {
        if (!stageKind(destination)) throw new InstallerError('The staging destination changed before replacement.');
        backupDirectory = path.join(pluginsDir, `.${PLUGIN_NAME}.backup-${build}-${randomUUID()}`);
        // Both move targets are resolved, fixed children of this installer-owned plugins directory.
        if (!contained(pluginsDir, backupDirectory)) throw new InstallerError('Invalid staging backup path.');
        renameDirectoryWithRetry(destination, backupDirectory, { checkParent: checkPluginsParent, enabled: liveUpgradeOptions.enabled });
      }
      try { renameDirectoryWithRetry(temporary, destination, { checkParent: checkPluginsParent, enabled: liveUpgradeOptions.enabled }); } catch (error) {
        if (backupDirectory) {
          try {
            if (fs.existsSync(destination)) throw new InstallerError('the installed path is occupied');
            renameDirectoryWithRetry(backupDirectory, destination, { checkParent: checkPluginsParent, enabled: liveUpgradeOptions.enabled });
          } catch (restoreError) {
            preserveTemporary = true;
            throw new InstallerError(`Publishing the staged bridge failed. ${installerMessage(error)} Rollback could not finish (${installerMessage(restoreError)}). Inspect ${primaryStageLabel} and its preserved predecessor ${path.basename(backupDirectory)} before retrying.`);
          }
        }
        throw error;
      }
    } catch (error) {
      stagingFailed = true;
      throw error;
    } finally {
      if (!preserveTemporary && fs.existsSync(temporary)) {
        const tempRetryOptions = { ...fileRetryOptions, checkParent: () => refuseLink(pluginsDir) };
        if (stagingFailed) {
          try { removeTemporaryStage(temporary, tempRetryOptions); } catch { /* do not mask the staging error */ }
        } else {
          removeTemporaryStage(temporary, tempRetryOptions);
        }
      }
    }
    let priorCatalog = null, published = false;
    const lockDirectory = path.join(path.dirname(marketplacePath), `.${PLUGIN_NAME}-marketplace-lock`);
    // `whileVacant` runs while neither this run's stage nor its predecessor occupies the installed path. An interruption
    // there leaves this run's stamp on both the moved stage and the predecessor, which the next run reports.
    const undoStage = whileVacant => {
      const { checkInstalled, removeMoved } = rollbackStageChecks({
        destination, temporary, label: 'stage', checkParent: () => refuseLink(pluginsDir), fileRetryOptions,
        unchangedStage: dir => unchangedStage(dir) && readJson(path.join(dir, 'package.json')).version === `${bundle.manifest.version.split('+')[0]}+codex.${build}`,
        expectedFiles: unchangedStage.expectedFiles,
      });
      renameDirectoryWithRetry(destination, temporary, { enabled: liveUpgradeOptions.enabled, checkParent: checkInstalled });
      let vacancyError = null;
      try { whileVacant?.(); } catch (error) { vacancyError = error; }
      if (fs.existsSync(destination)) throw new InstallerError(`${vacancyError ? installerMessage(vacancyError) : 'The installed path was occupied during rollback.'} This run's stage remains in ${path.basename(temporary)}${backupDirectory ? ` and the previous stage in ${path.basename(backupDirectory)}` : ''}.`);
      try { if (backupDirectory) renameDirectoryWithRetry(backupDirectory, destination, { checkParent: () => refuseLink(pluginsDir), enabled: liveUpgradeOptions.enabled }); } catch (e) { renameDirectoryWithRetry(temporary, destination, { checkParent: () => refuseLink(pluginsDir), enabled: liveUpgradeOptions.enabled }); throw e; }
      removeMoved();
      if (vacancyError) throw vacancyError;
    };
    // Compensate only what was committed: this run's whole catalog, or its exact row inside a later writer's catalog.
    const undoCatalog = () => {
      if (!published) return;
      checkAgentsParent();
      withInstallerLock(lockDirectory, '~/.agents/plugins/marketplace.json', () => {
        checkAgentsParent();
        refuseLink(marketplacePath);
        const current = readRawIfPresent(marketplacePath);
        if (current === priorCatalog) return;
        if (current === jsonText(marketplace)) {
          if (priorCatalog === null) {
            retryOnSharingError(() => {
              refuseLink(marketplacePath);
              try { fs.unlinkSync(marketplacePath); }
              catch (e) { if (e.code !== 'ENOENT') throw e; }
            }, { ...fileRetryOptions, checkParent: checkAgentsParent });
          } else {
            writeTextAtomic(marketplacePath, priorCatalog, { expectedPrevious: current, saveBackup: false, checkParent: checkAgentsParent, retryOptions: fileRetryOptions });
          }
        } else if (current === null) {
          if (priorCatalog !== null) throw new InstallerError('The prior marketplace was removed externally and could not be restored.');
        } else {
          const catalog = parseInstallerJson(current, 'the personal marketplace');
          if (!object(catalog) || !Array.isArray(catalog.plugins)) {
            throw new InstallerError('The bridge marketplace entry changed externally and was preserved.');
          }
          const rows = catalog.plugins.filter(entry => entry?.name === PLUGIN_NAME);
          const before = priorCatalog && parseInstallerJson(priorCatalog, 'the previous personal marketplace').plugins.find(entry => entry?.name === PLUGIN_NAME);
          if (!rows.length && !before) return;
          if (rows.length !== 1 || !isDeepStrictEqual(rows[0], marketplace.plugins.find(entry => entry?.name === PLUGIN_NAME))) throw new InstallerError('The bridge marketplace entry changed externally and was preserved.');
          catalog.plugins = catalog.plugins.flatMap(entry => entry !== rows[0] ? [entry] : before ? [before] : []);
          writeJsonAtomic(marketplacePath, catalog, { expectedPrevious: current, saveBackup: false, checkParent: checkAgentsParent, retryOptions: fileRetryOptions });
        }
      });
    };
    // The catalog goes first, so a client refreshed during the stage step reads the catalog it had before this run.
    undoPrimary = whileVacant => {
      const failures = [];
      for (const step of [undoCatalog, () => undoStage(whileVacant)]) { try { step(); } catch (error) { failures.push(error); } }
      combineRollbackErrors(failures);
    };
    try { if (codex) {
      checkAgentsParent();
      withInstallerLock(lockDirectory, '~/.agents/plugins/marketplace.json', () => {
        // Staging may take time: merge into the latest catalog under a short lock.
        // The final comparison also detects changes from non-cooperating writers
        // before the replacement, rather than reusing the pre-staging snapshot.
        checkAgentsParent();
        refuseLink(marketplacePath);
        const expectedPrevious = readRawIfPresent(marketplacePath);
        priorCatalog = expectedPrevious;
        marketplace = codexMarketplacePlan(marketplacePath, expectedPrevious);
        marketplaceBackup = writeJsonAtomic(marketplacePath, marketplace, { expectedPrevious, onPublished: () => { published = true; }, checkParent: checkAgentsParent, retryOptions: fileRetryOptions });
      });
    } } catch (error) {
      try { undoPrimary(); } catch {
        throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${stageAndBackup(primaryStageLabel, backupDirectory)} and ~/.agents/plugins/marketplace.json before retrying.`);
      }
      throw error;
    }
  }

  let agPrepared = null;
  if (antigravity) {
    try {
      agPrepared = prepareAntigravityStage({ root, bundle, homeDir, stateDir, baseEnv, build, liveUpgrade });
    } catch (error) {
      if (hasPrimary) {
        try { undoPrimary(); } catch {
          throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${stageAndBackup(primaryStageLabel, backupDirectory)} before retrying.`);
        }
      }
      throw error;
    }
  }

  let ocPrepared = null;
  if (opencode) {
    try {
      ocPrepared = prepareOpenCodeStage({ root, bundle, homeDir, env, baseEnv, build, liveUpgrade });
    } catch (error) {
      const rollbackFailures = [];
      if (agPrepared) { try { agPrepared.undo(); } catch (rollbackError) { rollbackFailures.push(rollbackError); } }
      if (hasPrimary) { try { undoPrimary(); } catch (rollbackError) { rollbackFailures.push(rollbackError); } }
      if (rollbackFailures.length) {
        const parts = [];
        if (destination) parts.push(stageAndBackup(primaryStageLabel, backupDirectory));
        if (agPrepared) parts.push(stageAndBackup(antigravityStageLabel, agPrepared.backupDirectory));
        throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${parts.join(', ')} before retrying. ${rollbackFailures.map(installerMessage).join(' ')}`);
      }
      throw error;
    }
  }

  const undo = whileVacant => {
    const failures = [];
    if (ocPrepared) { try { ocPrepared.undo(); } catch (error) { failures.push(error); } }
    if (agPrepared) { try { agPrepared.undo(); } catch (error) { failures.push(error); } }
    if (hasPrimary) { try { undoPrimary(whileVacant); } catch (error) { failures.push(error); } }
    combineRollbackErrors(failures);
  };

  return {
    destination,
    stateDir,
    marketplacePath: marketplace ? marketplacePath : null,
    marketplaceName: marketplace?.name ?? null,
    undo,
    build,
    backupDirectory,
    marketplaceBackup,
    codex,
    claude,
    antigravity,
    opencode,
    unchangedStage,
    antigravityDestination: agPrepared?.destination ?? null,
    antigravityBackupDirectory: agPrepared?.backupDirectory ?? null,
    antigravitySidecarPath: agPrepared?.sidecarPath ?? null,
    antigravitySidecarBackup: agPrepared?.sidecarBackup ?? null,
    antigravityUnchangedStage: agPrepared?.unchangedStage ?? null,
    antigravityMatchesRuntimeFiles: agPrepared?.matchesRuntimeFiles ?? null,
    antigravityInPlaceReplaced: Boolean(agPrepared?.inPlaceReplaced),
    opencodeConfigDir: ocPrepared?.configDir ?? null,
    opencodeDestination: ocPrepared?.destination ?? null,
    opencodeBackupDirectory: ocPrepared?.backupDirectory ?? null,
    opencodeSkillPath: ocPrepared?.skillPath ?? null,
    opencodeSkillBackup: ocPrepared?.skillBackup ?? null,
    opencodeConfigPath: ocPrepared?.configPath ?? null,
    opencodeConfigBackup: ocPrepared?.configBackup ?? null,
    opencodeConfigSkippedPath: ocPrepared?.configSkippedPath ?? null,
    opencodeConfigShadowedPath: ocPrepared?.configShadowedPath ?? null,
    opencodeConfigWarnings: ocPrepared?.configWarnings ?? [],
    opencodeManualConfigSnippet: ocPrepared?.manualConfigSnippet ?? null,
    opencodeUnchangedStage: ocPrepared?.unchangedStage ?? null,
    opencodeMatchesRuntimeFiles: ocPrepared?.matchesRuntimeFiles ?? null,
    opencodeInPlaceReplaced: Boolean(ocPrepared?.inPlaceReplaced),
  };
}

function clientOperation(command, args) {
  // The next argument may be a path or a selector from a private marketplace.
  return [command, ...args.slice(0, args[1] === 'marketplace' ? 3 : 2)].join(' ');
}

function clientRunner(env) {
  return (app, args, options) => run(app, args, { ...options, env });
}

function run(command, args, { cwd, env = process.env } = {}) {
  checkInstallerTracing(env);
  const codexBin = readEnv(env, 'MULTI_AGENT_BRIDGE_CODEX_BIN', process.platform);
  if (command === 'codex' && process.platform === 'win32' && codexBin && !/\.exe$/i.test(codexBin)) {
    throw new InstallerError('MULTI_AGENT_BRIDGE_CODEX_BIN must point to a native Codex .exe, not a .cmd/.bat shim or script.');
  }
  const resolveCodex = command === 'codex' && (process.platform === 'win32' || codexBin);
  const executable = resolveCodex ? resolveCodexExecutable({ env }) : process.platform === 'win32' ? `${command}.exe` : command;
  if (!executable) throw new InstallerError('Cannot find the native Codex executable. Install Codex or set MULTI_AGENT_BRIDGE_CODEX_BIN.');
  const result = spawnSync(executable, args, {
    cwd, env: scrubChildEnv(env), shell: false, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw new InstallerError(`Could not run ${command}. Check that the CLI is installed and available on PATH.`);
  if (result.status !== 0) {
    throw new InstallerError(`${clientOperation(command, args)} failed (${result.status ?? result.signal}). Check the client configuration and authentication before retrying.`);
  }
  return result.stdout.trim();
}

function readList(output, key) {
  const parsed = parseInstallerJson(output, `the application CLI's ${key} listing`);
  const list = Array.isArray(parsed) ? parsed : parsed?.[key];
  if (!Array.isArray(list)) throw new InstallerError(`The application CLI returned an unsupported ${key} listing.`);
  return list;
}

function registeredPath(entry) {
  const source = entry?.source;
  if (object(source) && !['directory', 'local', undefined].includes(source.source)) return null;
  const candidates = [source?.path, typeof source === 'string' ? source : null,
    entry?.path, entry?.installLocation, entry?.location];
  return candidates.find(value => typeof value === 'string' && path.isAbsolute(value)) ?? null;
}

function samePath(left, right) {
  try {
    const a = fs.statSync(left, { bigint: true }), b = fs.statSync(right, { bigint: true });
    if (a.ino && b.ino) return a.dev === b.dev && a.ino === b.ino;
    return fs.realpathSync.native(left) === fs.realpathSync.native(right);
  } catch { return path.resolve(left) === path.resolve(right); }
}

/** A tree's directories and regular files in a fixed order with their bytes; null when it holds a link, another entry or cannot be read. */
function treeFiles(dir) {
  const files = [];
  const walk = (folder, prefix) => fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).every(entry => {
    const name = prefix + entry.name, file = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) { files.push([`${name}/`, null]); return walk(file, `${name}/`); }
    if (entry.isFile()) { files.push([name, fs.readFileSync(file)]); return true; }
    return false;
  });
  try { return fs.lstatSync(dir).isDirectory() && walk(dir, '') ? files : null; } catch { return null; }
}
const sameFiles = (a, b) => Boolean(a && b) && a.length === b.length &&
  a.every(([name, data], n) => name === b[n][0] && (data === null ? b[n][1] === null : b[n][1] !== null && data.equals(b[n][1])));

function directories(dir, keep = () => true) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(keep).map(entry => path.join(dir, entry.name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
/** Verified installer stages on disk: the installed one first, then retained backups from newest to oldest. */
function installerStages(homeDir) {
  return directories(path.resolve(homeDir, 'plugins'), entry => entry.isDirectory() && !entry.isSymbolicLink() &&
    (entry.name === PLUGIN_NAME || namedBackup(entry.name))).sort((a, b) => path.basename(a) === PLUGIN_NAME ? -1 :
    path.basename(b) === PLUGIN_NAME ? 1 : a < b ? 1 : -1).filter(stageKind);
}
/** The installer stage that holds exactly the files a client runs, with those files kept to recheck later. */
function stageHolding(copyFiles, stages) {
  if (!copyFiles) return null;
  for (const [stage, files] of stages) if (sameFiles(files(), copyFiles)) return { holder: stage, files: copyFiles };
  return null;
}
function stageFiles(homeDir) {
  return installerStages(homeDir).map(stage => { let files; return [stage, () => files === undefined ? (files = treeFiles(stage)) : files]; });
}
const codexCacheDirectory = ({ homeDir, env, marketplaceName }) => path.join(installerCodexHome({ env, homeDir }), 'plugins', 'cache', marketplaceName, PLUGIN_NAME);

/** Codex's add replaces its cached copy of a plugin. Hand it over only when a stage here holds the same bytes. Returns each copy with the stage holding it. */
function checkCodexCache({ homeDir, env, marketplaceName, stagedCopy, preflight = true, stages = stageFiles(homeDir) }) {
  return directories(codexCacheDirectory({ homeDir, env, marketplaceName })).map(copy => {
    if (fs.lstatSync(copy).isDirectory()) {
      if (stagedCopy?.(copy)) return { copy, held: null };
      const held = stageHolding(treeFiles(copy), stages);
      if (held) return { copy, held };
    }
    throw new InstallerError(`Codex keeps a copy of the bridge in its plugin cache that differs from every installer stage, and updating replaces that folder. ${preflight ? 'Nothing was changed.' : 'The cache was left alone.'} To keep its contents, move the folder out of the Codex cache; otherwise delete it. Then run the installer again.`);
  });
}

function disabledUpdate(id) {
  return new InstallerError(`Codex has ${publicPluginLabel(id)} turned off. Its update command would turn it on, so the installer did not update it. To keep it off, leave this Codex installation alone; use --claude, --antigravity, --opencode, or a combination such as --claude --antigravity to update other clients alone. When you want to use it again, turn it on in Codex and rerun the installer.`);
}
const CLAUDE_SELECTOR = `${PLUGIN_NAME}@${CLAUDE_MARKETPLACE}`;
const ownClaudeEntry = entry => (entry.id === CLAUDE_SELECTOR || entry.name === CLAUDE_SELECTOR ||
  (entry.name === PLUGIN_NAME && entry.marketplace === CLAUDE_MARKETPLACE)) && (entry.scope === undefined || entry.scope === 'user');
// Claude loads a plugin from a local-path marketplace in place and lists that folder and the version it loads there;
// otherwise it loads its cached copy at installPath.
const claudeLoads = entry => typeof entry.readFromFolder === 'string' ? { version: entry.folderVersion, folder: entry.readFromFolder } : { version: entry.version, folder: entry.installPath };
/** What a client loads, from the folder it loads: its version and the installer stage holding exactly those files. */
function inUse(version, copy, stages) {
  const files = typeof copy === 'string' && path.isAbsolute(copy) ? treeFiles(copy) : null;
  return { version: typeof version === 'string' ? version : null, files, holder: stageHolding(files, stages)?.holder };
}

/** Before any change: Codex state must be readable, its cache must be ours to replace, and no other source may keep serving the bridge.
 * Returns what each selected, registered client runs now, which a failed run restores. */
function checkRegistrations({ homeDir, env, execute, selection }) {
  const others = [], prior = {}, stages = stageFiles(homeDir);
  if (selection.codex) {
    refuseLink(path.resolve(homeDir, '.agents'));
    refuseLink(path.resolve(homeDir, '.agents', 'plugins'));
    const marketplaceName = codexMarketplacePlan(path.resolve(homeDir, '.agents', 'plugins', 'marketplace.json')).name;
    const config = codexConfig({ homeDir, env });
    // Let the native loader validate the full configuration (including scalar values and host-specific types)
    // without loading marketplaces or changing registrations. Membership itself still comes from the table.
    if (config.text) try { execute('codex', ['features', 'list']); } catch {
      throw new InstallerError(`Codex could not validate config.toml. Nothing was changed. Run \`codex features list\` and resolve its configuration error before retrying.`);
    }
    const selector = `${PLUGIN_NAME}@${marketplaceName}`;
    if (config.plugins.get(selector)?.enabled === false) throw disabledUpdate(selector);
    for (const [id, { enabled }] of config.plugins) {
      const market = id.slice(PLUGIN_NAME.length + 1);
      if (!id.startsWith(`${PLUGIN_NAME}@`) || market === marketplaceName || enabled === false) continue;
      if (publicPluginLabel(id) !== id) {
        others.push(`Codex has ${PLUGIN_NAME} turned on in another marketplace. Turn off or remove that registration in Codex before switching sources.`);
        continue;
      }
      others.push(`Codex has ${id} turned on. To switch to this installer, run \`codex plugin remove ${id}\` or turn it off in Codex. To stay on that source, update it from the ${market} marketplace instead.`);
    }
    // Codex names its single cached copy by version. Several copies or none leave the version in use unknown.
    const copies = checkCodexCache({ homeDir, env, marketplaceName, stages });
    if (config.plugins.has(selector)) prior.codex = copies.length === 1 ? { version: path.basename(copies[0].copy), ...copies[0].held } : inUse(null);
  }
  if (selection.claude) {
    const listed = readList(execute('claude', ['plugin', 'list', '--json']), 'plugins'), own = listed.filter(ownClaudeEntry);
    if (own.length) prior.claude = own.length === 1 ? inUse(claudeLoads(own[0]).version, claudeLoads(own[0]).folder, stages) : inUse(null);
    for (const entry of listed) {
      const id = pluginSelector(entry), scope = entry.scope ?? 'user';
      if (typeof id !== 'string' || !id.startsWith(`${PLUGIN_NAME}@`) || id === CLAUDE_SELECTOR) continue;
      let status = 'turned on';
      if (entry.enabled === false) {
        if (!['local', 'project'].includes(scope) && !entry.projectPath) continue;
        // Outside its project even an enabled project registration can be listed as disabled.
        let scoped;
        if (typeof entry.projectPath === 'string' && path.isAbsolute(entry.projectPath)) try {
          scoped = readList(execute('claude', ['plugin', 'list', '--json'], { cwd: entry.projectPath }), 'plugins')
            .filter(row => pluginSelector(row) === id && row.scope === scope && row.projectPath === entry.projectPath);
        } catch { /* Inaccessible project: do not assume it is disabled. */ }
        if (scoped?.length === 1 && scoped[0].enabled === false) continue;
        if (scoped?.length !== 1 || scoped[0].enabled !== true) status = 'with an unverified enabled state';
      }
      const where = entry.projectPath ? ' in the owning project' : '';
      const knownScope = ['user', 'local', 'project'].includes(scope);
      if (!knownScope || publicPluginLabel(id) !== id) {
        const detail = knownScope ? ` (${scope} scope)` : '';
        const option = knownScope ? ` with --scope ${scope}` : '';
        others.push(`Claude has ${PLUGIN_NAME}${detail} ${status} from another source. Run \`claude plugin list\`${where}, then disable or uninstall that registration${option} before switching sources.`);
        continue;
      }
      others.push(`Claude has ${id} (${scope} scope) ${status}. To switch to this installer, run \`claude plugin uninstall ${id} --scope ${scope}\` or \`claude plugin disable ${id} --scope ${scope}\`${where}. To stay on that source, run \`claude plugin update ${id} --scope ${scope}\`${where} instead of this installer.`);
    }
  }
  if (others.length) throw new InstallerError([`Another enabled ${PLUGIN_NAME} registration would keep serving beside this installation, so nothing was changed.`, ...others.map(line => `- ${line}`), 'Then run the installer again.'].join('\n'));
  return prior;
}

export function installApplications(prepared, { homeDir = os.homedir(), env = process.env, execute = clientRunner(env),
  log = console.log, grantPermission = grantClaudeSendPermission, undoNew = [], restorePrior = [], liveUpgrade } = {}) {
  if (prepared.codex) {
    const selector = `${PLUGIN_NAME}@${prepared.marketplaceName}`;
    const registered = () => codexConfig({ homeDir, env }).plugins.get(selector);
    // Read before any Codex change; an unreadable configuration stops here and the stage is restored.
    const before = registered();
    if (before?.enabled === false) throw disabledUpdate(selector);
    // A later client can fail (or a user can edit the cache) after preflight. Check again at every
    // destructive native call, including compensation after the newly staged directory was rolled back.
    const verifyCache = () => checkCodexCache({ homeDir, env, marketplaceName: prepared.marketplaceName, stagedCopy: prepared.unchangedStage, preflight: false });
    const changed = () => new InstallerError('The Codex plugin registration changed. The installer left it alone.');
    const remove = added => {
      verifyCache();
      const current = registered();
      if (!current) return;
      if (added.enabled !== true || Object.keys(added.table).length !== 1 || !isDeepStrictEqual(current, added)) throw changed();
      execute('codex', ['plugin', 'remove', selector, '--json']);
    };
    const checkAdd = (expected, restoring = false) => {
      verifyCache();
      if (restoring) {
        refuseLink(path.resolve(homeDir, '.agents'));
        refuseLink(path.resolve(homeDir, '.agents', 'plugins'));
        refuseLink(prepared.marketplacePath);
        const catalog = optionalJson(prepared.marketplacePath);
        const rows = Array.isArray(catalog?.plugins) ? catalog.plugins.filter(row => row?.name === PLUGIN_NAME) : null;
        if (catalog?.name !== prepared.marketplaceName || rows?.length !== 1 || rows[0].source?.source !== 'local' || rows[0].source?.path !== `./plugins/${PLUGIN_NAME}`) {
          throw new InstallerError('The current Codex marketplace does not select the verified stage. Codex was not refreshed.');
        }
      }
      const current = registered();
      if (current?.enabled === false) throw disabledUpdate(selector);
      if (!isDeepStrictEqual(current, expected)) throw changed();
    };
    const add = () => execute('codex', ['plugin', 'add', selector, '--json']);
    checkAdd(before);
    // The CLI can fail after writing config.toml. Only compensate an attempted
    // mutation, and only while its resulting registration still matches.
    try { add(); } finally {
      const after = registered();
      if (after && before) restorePrior.push({ app: 'codex', refresh() { checkAdd(after, true); add(); } });
      else if (after) undoNew.push(() => remove(after));
    }
    log('Codex plugin installed or updated.');
  }
  if (prepared.claude) {
    const sources = () => readList(execute('claude', ['plugin', 'marketplace', 'list', '--json']), 'marketplaces').filter(entry => entry.name === CLAUDE_MARKETPLACE);
    const registered = sources();
    if (registered.length > 1) throw new InstallerError('Claude reports duplicate local bridge marketplaces.');
    const selectsStage = entry => {
      if (!entry || (object(entry.source) && !['directory', 'local', undefined].includes(entry.source.source))) return false;
      let location = registeredPath(entry);
      if (!location) {
        const registry = optionalJson(path.join(claudeConfigDir(homeDir, env), 'plugins', 'known_marketplaces.json'));
        location = registeredPath(registry?.[CLAUDE_MARKETPLACE]);
      }
      return location && samePath(location, prepared.destination);
    };
    if (registered.length) {
      if (!selectsStage(registered[0])) {
        throw new InstallerError('Claude already has this marketplace name with a different or unverifiable source. Resolve the conflict before installing.');
      }
    } else {
      const remove = () => execute('claude', ['plugin', 'marketplace', 'remove', CLAUDE_MARKETPLACE, '--json']);
      try { execute('claude', ['plugin', 'marketplace', 'add', prepared.destination, '--scope', 'user']); }
      catch (error) {
        undoNew.push(() => {
          const found = sources();
          if (!found.length) return;
          if (found.length !== 1 || !selectsStage(found[0])) throw new InstallerError('Marketplace ownership is uncertain.');
          remove();
        });
        throw error;
      }
      undoNew.push(remove);
    }
    const selector = CLAUDE_SELECTOR;
    const installed = readList(execute('claude', ['plugin', 'list', '--json']), 'plugins').some(ownClaudeEntry);
    const apply = () => execute('claude', ['plugin', installed ? 'update' : 'install', selector, '--scope', 'user', '--json']);
    if (installed) restorePrior.push({ app: 'claude', refresh: () => {
      const current = sources();
      if (current.length !== 1 || !selectsStage(current[0])) throw new InstallerError('The current Claude marketplace does not select the verified stage. Claude was not refreshed.');
      apply();
    } });
    const remove = () => execute('claude', ['plugin', 'uninstall', selector, '--scope', 'user', '--json']);
    try { apply(); } catch (error) {
      if (!installed) undoNew.push(() => { if (readList(execute('claude', ['plugin', 'list', '--json']), 'plugins').some(ownClaudeEntry)) remove(); });
      throw error;
    }
    if (!installed) undoNew.push(remove);
    log(`Claude plugin ${installed ? 'updated' : 'installed'}.`);
    const granted = grantPermission({ homeDir, env, liveUpgrade });
    if (granted.backup) prepared.settingsBackup = granted.backup;
    log(granted.added ? `Allowed Claude outbound bridge tool: ${CLAUDE_SEND_PERMISSION}` : `Claude outbound bridge tool was already allowed: ${CLAUDE_SEND_PERMISSION}`);
    if (granted.backup) log(`Previous Claude settings backup: ${backupFolder}/settings.json.previous`);
  }
}

export async function main(args = process.argv.slice(2), options = {}) {
  try { return await install(args, options); }
  catch (error) { throw new Error(installerMessage(error)); }
}

async function install(args, { homeDir = os.homedir(), env = process.env,
  execute: invoke, log = console.log, liveUpgrade } = {}) {
  const execute = (app, argv, options) => {
    const operation = clientOperation(app, argv);
    try { return invoke(app, argv, options); }
    catch (error) {
      if (error instanceof InstallerError) throw error;
      throw new InstallerError(`${operation} failed. Check that the CLI is installed, configured and authenticated.`);
    }
  };
  if (args.includes('--help') || args.includes('-h')) {
    log('Usage: node scripts/install.mjs [--all | [--claude] [--codex] [--antigravity] [--opencode]] [--prepare-only]\nDefault (--all): install for Claude and Codex, automatically include Antigravity when ~/.gemini/config exists, and automatically include OpenCode when its config directory or service.json exists. Combine individual client flags for custom setups (for example: --claude --antigravity, --claude --opencode, --antigravity --opencode, or --opencode). A normal Claude installation grants only its send MCP tool in user permissions.allow. --prepare-only stages files and local catalogs without invoking Claude or Codex CLIs or changing tool permissions.');
    return;
  }
  const seenArgs = new Set();
  for (const arg of args) {
    if (!['--all', '--codex', '--claude', '--antigravity', '--opencode', '--prepare-only'].includes(arg)) throw new InstallerError('Unknown option. Run node scripts/install.mjs --help for supported flags.');
    if (seenArgs.has(arg)) throw new InstallerError(`Duplicate option: ${arg}`);
    seenArgs.add(arg);
  }
  const selected = args.filter(arg => ['--all', '--codex', '--claude', '--antigravity', '--opencode'].includes(arg));
  if (selected.includes('--all') && selected.length > 1) {
    throw new InstallerError('Cannot combine --all with --claude, --codex, --antigravity, or --opencode.');
  }
  checkEnvironment(env);
  const useAll = selected.length === 0 || selected.includes('--all');
  const selection = {
    codex: useAll || selected.includes('--codex'),
    claude: useAll || selected.includes('--claude'),
    antigravity: selected.includes('--antigravity') || (useAll && hasAntigravityConfigDir(homeDir)),
    opencode: selected.includes('--opencode') || (useAll && hasOpenCodeInstallation(homeDir, env)),
  };
  // Read-only preflight before creating any lock directory (so a failed --antigravity/--opencode preflight never creates config dirs).
  const preflightBundle = checkManifests(projectRoot, { checkNative: false, allowConfiguredSource: true });
  const { stateDir: preflightStateDir, baseEnv: preflightBaseEnv } = resolveInstallEnv({
    bundle: preflightBundle,
    homeDir,
    env,
    log: () => {},
  });
  const selectedBinary = preflightBaseEnv.MULTI_AGENT_BRIDGE_CODEX_BIN;
  invoke ??= clientRunner(selectedBinary ? { ...env, MULTI_AGENT_BRIDGE_CODEX_BIN: selectedBinary } : env);
  if (selection.antigravity) {
    const geminiDir = path.resolve(homeDir, '.gemini');
    const agConfigDir = antigravityConfigDir(homeDir);
    const agPluginsDir = path.join(agConfigDir, 'plugins');
    const agDestination = path.join(agPluginsDir, PLUGIN_NAME);
    const sidecarsDir = path.join(agConfigDir, 'sidecars');
    const sidecarDir = path.join(sidecarsDir, ANTIGRAVITY_SIDECAR_ID);
    for (const target of [
      geminiDir, agConfigDir, agPluginsDir, agDestination,
      sidecarsDir, sidecarDir, path.join(sidecarDir, 'sidecar.json'),
      path.join(sidecarDir, stageMarker), path.join(sidecarDir, backupFolder),
    ]) refuseLink(target);
    for (const dirTarget of [geminiDir, agConfigDir, agPluginsDir, sidecarsDir]) {
      try {
        const stat = fs.lstatSync(dirTarget);
        if (!stat.isDirectory()) throw new InstallerError('Antigravity configuration path is not a directory.');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    assertSidecarDirectoryOwned(sidecarDir);
    const agManifest = { ...preflightBundle.manifest, version: preflightBundle.manifest.version.split('+')[0] };
    const agPortableMcp = structuredClone(preflightBundle.mcp);
    agPortableMcp.mcpServers[PLUGIN_NAME].env = {
      ...preflightBaseEnv,
      MULTI_AGENT_BRIDGE_INSTALL_ROOT: agDestination,
      MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
    };
    antigravityPluginFiles(agManifest, agPortableMcp, { stateDir: preflightStateDir, installRoot: agDestination });
    antigravitySidecarConfig({ installRoot: agDestination });
  }
  if (selection.opencode) {
    const ocConfigDir = opencodeConfigDir(homeDir, env);
    refuseOpenCodeConfigLinks(homeDir, ocConfigDir, env);
    try {
      const stat = fs.lstatSync(ocConfigDir);
      if (!stat.isDirectory()) throw new InstallerError('OpenCode configuration path is not a directory.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const ocDestination = path.join(ocConfigDir, PLUGIN_NAME);
    const ocSkillsDir = path.join(ocConfigDir, 'skills');
    const ocBridgeSkillDir = path.join(ocSkillsDir, 'bridge');
    for (const target of [ocDestination, ocSkillsDir, ocBridgeSkillDir, path.join(ocBridgeSkillDir, 'SKILL.md')]) refuseLink(target);
    const ocServerEntry = opencodeMcpServerEntry({
      mcpScriptPath: path.join(ocDestination, 'scripts', 'mcp.mjs'),
      env: {
        ...preflightBaseEnv,
        MULTI_AGENT_BRIDGE_INSTALL_ROOT: ocDestination,
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
      },
    });
    planOpenCodeConfig({ configDir: ocConfigDir, serverEntry: ocServerEntry });
  }
  const runLocked = () => installSelected(args, { homeDir, env, execute, log, selection, liveUpgrade });
  let prepared;
  if (selection.codex || selection.claude) {
    const pluginsDir = path.resolve(homeDir, 'plugins'); refuseLink(pluginsDir);
    prepared = withInstallerLock(path.join(pluginsDir, `.${PLUGIN_NAME}-install-lock`),
      'the staged files in ~/plugins and the personal catalog ~/.agents/plugins/marketplace.json',
      runLocked);
  } else {
    prepared = runLocked();
  }
  const codexPipePath = readEnv(env, 'CODEX_APP_TOOLS_PIPE_PATH', process.platform);
  const codexThreadId = readEnv(env, 'CODEX_THREAD_ID', process.platform);
  const claudeSocket = readEnv(env, 'CLAUDE_CODE_MESSAGING_SOCKET', process.platform);
  if (!args.includes('--prepare-only') && codexPipePath && codexThreadId && !claudeSocket) {
    try {
      const { publishCodexHost } = await import('../lib/providers/codex/host.mjs');
      await publishCodexHost({ stateDir: prepared.stateDir,
      pipePath: codexPipePath, threadId: codexThreadId });
      log('Registered this Codex Desktop host for local conversation discovery.');
    } catch { log('Bridge installed; Desktop registration was not refreshed. Run bridge_doctor in the intended Codex Desktop chat.'); }
  }
  return prepared;
}

function finishCleanup(prepared, homeDir, env, log, liveUpgrade) {
  const retryEnabled = resolveLiveUpgradeOptions(liveUpgrade).enabled;
  if (prepared.codex || prepared.claude) {
    try {
      if (!pruneInstallationBackups(prepared, homeDir, env, retryEnabled)) log('Older installer backups were kept: the installer could not compare them with the Codex plugin cache to tell which one Codex still runs.');
    } catch { prepared.cleanupPending = true; log('Bridge installed; an older installer backup could not be pruned. Leave it until the file is no longer in use.'); }
  }
  if (prepared.antigravity) {
    try {
      pruneAntigravityBackups(prepared, homeDir, retryEnabled);
    } catch { prepared.cleanupPending = true; log('Bridge installed; an older Antigravity installer backup could not be pruned. Leave it until the file is no longer in use.'); }
  }
  if (prepared.opencode) {
    try {
      pruneOpenCodeBackups(prepared, homeDir, env, retryEnabled);
    } catch { prepared.cleanupPending = true; log('Bridge installed; an older OpenCode installer backup could not be pruned. Leave it until the file is no longer in use.'); }
  }
}

/** After a rollback, name each client whose version is not, or cannot be shown to be, the one it loaded before this run, and its recovery source. */
function publicVersion(version) {
  return typeof version === 'string' && version.length <= 64 && (stageStamp.test(version) || /^\d+\.\d+\.\d+$/.test(version)) ? version : null;
}

function rollbackVersions({ prior, prepared, homeDir, env, execute }) {
  // Claude can load the shared stage in place even if an early failure never reached its update command.
  const notes = Object.entries(prior).map(([app, before]) => {
    let now = null, loaded = null, off = false;
    try {
      if (app === 'codex') {
        const copies = directories(codexCacheDirectory({ homeDir, env, marketplaceName: prepared.marketplaceName }));
        if (copies.length === 1) { loaded = copies[0]; now = path.basename(loaded); }
        off = codexConfig({ homeDir, env }).plugins.get(`${PLUGIN_NAME}@${prepared.marketplaceName}`)?.enabled === false;
      } else {
        const own = readList(execute('claude', ['plugin', 'list', '--json']), 'plugins').filter(ownClaudeEntry);
        if (own.length === 1) { const { folder, version } = claudeLoads(own[0]); loaded = folder; now = typeof version === 'string' ? version : null; }
        off = own.length === 1 && own[0].enabled === false;
      }
    } catch { /* An unreadable state is reported as unverified. */ }
    const previousVersion = publicVersion(before.version);
    now = publicVersion(now);
    const sameStamp = previousVersion && now === previousVersion;
    if (sameStamp && typeof loaded === 'string' && path.isAbsolute(loaded) && sameFiles(treeFiles(loaded), before.files)) return null;
    const name = app === 'codex' ? 'Codex' : 'Claude';
    // The previous files may sit in another verified stage after an incomplete rollback, not only where they were found.
    const kept = before.files && stageHolding(before.files, stageFiles(homeDir))?.holder;
    const recovery = kept ? ` Its previous files remain in ${path.basename(kept)}.`
      : previousVersion ? ` The installer kept no verified copy of ${previousVersion}; its recovery source is the ${previousVersion.split('+')[0]} release package.${/^1\.0\./.test(previousVersion) ? ' Before running that older installer, copy stage backups aside: it removes them by name, including newer or edited backups.' : ''}` : '';
    const state = off ? `it is turned off with ${now} installed` : `it now loads ${now} at its next start`;
    if (sameStamp) return `${name}'s rollback is unverified: ${state}, but the files could not be verified against the copy it loaded before this run.${recovery}`;
    if (previousVersion && now) return `Version rollback did not complete for ${name}: before this run it loaded ${previousVersion}, and ${state}.${recovery}`;
    return `${name}'s version after rollback is unverified: ${previousVersion ? `before this run it loaded ${previousVersion}` : 'its version before this run could not be identified'}, and ${now ? state : 'its current version could not be read'}.${recovery}`;
  }).filter(Boolean);
  return notes.length ? ` ${notes.join(' ')}` : '';
}

function installSelected(args, { homeDir, env, execute, log, selection, liveUpgrade }) {
  let prior = {};
  // Refuse an invalid source or route before removing a working legacy install.
  checkManifests(projectRoot, { checkNative: false, allowConfiguredSource: true });
  const sshHostEnv = readEnvPresence(env, 'MULTI_AGENT_BRIDGE_SSH_HOST', process.platform);
  if (sshHostEnv.present) {
    try { validateSshHostAlias(sshHostEnv.value); }
    catch { throw new InstallerError('MULTI_AGENT_BRIDGE_SSH_HOST must be an SSH host alias without options or shell characters.'); }
  }
  const implicitAll = !args.some(arg => ['--claude', '--codex', '--antigravity', '--opencode'].includes(arg));
  if (!args.includes('--prepare-only')) {
    for (const app of ['claude', 'codex']) {
      if (!selection[app]) continue;
      try {
        execute(app, ['--version']);
      } catch (error) {
        if (implicitAll) {
          const otherFlag = app === 'claude' ? '--codex' : '--claude';
          const appLabel = app === 'claude' ? 'Claude Code' : 'Codex';
          throw new InstallerError(`${installerMessage(error)}\nIf you do not use ${appLabel}, select only the clients you have installed (for example: node scripts/install.mjs ${otherFlag} --antigravity or --opencode).`);
        }
        throw error;
      }
    }
    if (selection.claude) grantClaudeSendPermission({ homeDir, env, preview: true });
    if (selection.claude || selection.codex) prior = checkRegistrations({ homeDir, env, execute, selection });
  }
  const runMutating = () => {
    const prepared = prepareInstallation({ homeDir, env, log, liveUpgrade, ...selection });
    if (prepared.destination) log(`Prepared ${PLUGIN_NAME} in ${primaryStageLabel}`);
    if (prepared.backupDirectory) log(`Previous staged files: ~/plugins/${path.basename(prepared.backupDirectory)}`);
    if (prepared.marketplaceBackup) log(`Personal marketplace backup: ~/.agents/plugins/${backupFolder}/marketplace.json.previous`);
    if (prepared.antigravityDestination) log(`Prepared ${PLUGIN_NAME} Antigravity plugin in ${antigravityStageLabel}`);
    if (prepared.antigravityInPlaceReplaced) log(`Updated ${PLUGIN_NAME} Antigravity plugin files in place while Antigravity was running; changes will take effect after restarting Antigravity (and any running antigravity-host.mjs).`);
    if (prepared.antigravityBackupDirectory) log(`Previous Antigravity plugin files: ~/.gemini/config/${path.basename(prepared.antigravityBackupDirectory)}`);
    if (prepared.antigravitySidecarPath) log(`Prepared Antigravity host sidecar in ~/.gemini/config/sidecars/${ANTIGRAVITY_SIDECAR_ID}/sidecar.json`);
    if (prepared.antigravitySidecarBackup) log(`Previous Antigravity sidecar backup: ${backupFolder}/sidecar.json.previous`);
    if (prepared.opencodeDestination) log(`Prepared ${PLUGIN_NAME} OpenCode runtime in the OpenCode configuration directory.`);
    if (prepared.opencodeInPlaceReplaced) log(`Updated ${PLUGIN_NAME} OpenCode runtime files in place while OpenCode was running; changes will take effect after restarting OpenCode (and running \`opencode service restart\`).`);
    if (prepared.opencodeBackupDirectory) log(`Previous OpenCode runtime files: ${path.basename(prepared.opencodeBackupDirectory)}`);
    if (prepared.opencodeSkillPath) log('Prepared OpenCode bridge skill in skills/bridge/SKILL.md.');
    if (prepared.opencodeSkillBackup) log(`Previous OpenCode bridge skill backup: ${backupFolder}/SKILL.md.previous`);
    if (prepared.opencodeConfigPath) log(`Updated OpenCode MCP configuration in ${path.basename(prepared.opencodeConfigPath)}.`);
    if (prepared.opencodeConfigBackup) log(`Previous OpenCode configuration backup: ${backupFolder}/${path.basename(prepared.opencodeConfigBackup)}`);
    for (const warning of prepared.opencodeConfigWarnings ?? []) log(warning);
    if (prepared.opencodeConfigSkippedPath && prepared.opencodeManualConfigSnippet) {
      if (prepared.opencodeConfigShadowedPath) {
        log(`Left ${path.basename(prepared.opencodeConfigSkippedPath)} untouched because it contains comments or trailing commas (JSONC), and left opencode.json untouched because OpenCode loads opencode.jsonc with higher precedence over opencode.json. Add the following entry to ${path.basename(prepared.opencodeConfigSkippedPath)} (and remove any stale "${PLUGIN_NAME}" entry from opencode.json or legacy flat mcp["${PLUGIN_NAME}"] key if present).`);
      } else {
        log(`Left ${path.basename(prepared.opencodeConfigSkippedPath)} untouched because it contains comments or trailing commas (JSONC). Add the following entry to ${path.basename(prepared.opencodeConfigSkippedPath)} (and remove any legacy flat mcp["${PLUGIN_NAME}"] key if present).`);
      }
      // This is the literal configuration the user needs to paste, separate from status messages.
      log(prepared.opencodeManualConfigSnippet);
    }
    if (args.includes('--prepare-only')) {
      finishCleanup(prepared, homeDir, env, log, liveUpgrade);
      log('Preparation complete. No application plugin commands were run.');
      return prepared;
    }
    if (prepared.claude || prepared.codex) {
      const undoNew = [], restorePrior = [];
      try { installApplications(prepared, { homeDir, env, execute, log, undoNew, restorePrior, liveUpgrade }); }
      catch (error) {
        const failures = [], pending = new Set(restorePrior);
        for (const undo of undoNew.reverse()) { try { undo(); } catch (e) { failures.push(e); } }
        // Return each client to the files it ran before this run. A retained older stage holding them is served from
        // the installed path while that path is vacant; the other clients refresh from the restored previous stage.
        const refreshFromStage = ({ app, refresh }) => {
          if (!prior[app]?.files || !sameFiles(treeFiles(prepared.destination), prior[app].files)) return;
          try { refresh(); } catch (e) { failures.push(e); }
        };
        const retryEnabled = resolveLiveUpgradeOptions(liveUpgrade).enabled;
        const pluginsDir = path.dirname(prepared.destination);
        const checkPluginsParent = () => refuseLink(pluginsDir);
        const serveRetained = () => {
          for (const holder of new Set(restorePrior.map(({ app }) => prior[app]?.holder))) {
            const group = restorePrior.filter(({ app }) => prior[app]?.holder === holder);
            if (!holder || holder === prepared.destination || !sameFiles(treeFiles(holder), prior[group[0].app].files)) continue;
            renameDirectoryWithRetry(holder, prepared.destination, { checkParent: checkPluginsParent, enabled: retryEnabled });
            for (const restore of group) { pending.delete(restore); refreshFromStage(restore); }
            try { renameDirectoryWithRetry(prepared.destination, holder, { checkParent: checkPluginsParent, enabled: retryEnabled }); }
            catch (e) { throw new InstallerError(`The retained stage ${path.basename(holder)} could not return from ${primaryStageLabel} because the rename failed. ${installerMessage(e)}`); }
          }
        };
        try { prepared.undo(serveRetained); } catch (e) { failures.push(e); }
        for (const restore of pending) refreshFromStage(restore);
        const versions = rollbackVersions({ prior, prepared, homeDir, env, execute });
        const inspectParts = [];
        if (prepared.destination) inspectParts.push(stageAndBackup(primaryStageLabel, prepared.backupDirectory));
        if (prepared.antigravityDestination) inspectParts.push(stageAndBackup(antigravityStageLabel, prepared.antigravityBackupDirectory));
        if (prepared.antigravitySidecarPath) inspectParts.push('the Antigravity sidecar configuration');
        if (prepared.opencodeDestination) inspectParts.push(stageAndBackup(openCodeStageLabel, prepared.opencodeBackupDirectory));
        if (prepared.opencodeSkillPath) inspectParts.push('the OpenCode bridge skill');
        if (prepared.opencodeConfigPath) inspectParts.push('the OpenCode configuration');
        if (failures.length) throw new InstallerError(`${installerMessage(error)} Rollback could not finish. Inspect ${inspectParts.join(', ')} and the selected registrations before retrying. ${failures.map(installerMessage).join(' ')}${versions}`);
        if (versions) throw new InstallerError(`${installerMessage(error)}${versions}`);
        throw error;
      }
      // Cut over only after the replacement works. A cleanup failure is not a failed installation.
      try {
        migrateLegacyInstallation({ homeDir, env, execute, log, claude: prepared.claude, codex: prepared.codex, saveSettingsBackup: !prepared.settingsBackup, onPending: () => { prepared.cleanupPending = true; }, liveUpgrade });
        if (prepared.codex) {
          const liveUpgradeOptions = resolveLiveUpgradeOptions(liveUpgrade);
          const fileRetryOptions = { timeoutMs: liveUpgradeOptions.fileTimeoutMs, enabled: liveUpgradeOptions.enabled };
          const agentsDir = path.resolve(homeDir, '.agents');
          const agentsPluginsDir = path.join(agentsDir, 'plugins');
          const checkAgentsParent = () => {
            refuseLink(agentsDir);
            refuseLink(agentsPluginsDir);
          };
          checkAgentsParent();
          refuseLink(prepared.marketplacePath);
          withInstallerLock(path.join(path.dirname(prepared.marketplacePath), `.${PLUGIN_NAME}-marketplace-lock`), '~/.agents/plugins/marketplace.json', () => {
            checkAgentsParent();
            refuseLink(prepared.marketplacePath);
            const previous = readRawIfPresent(prepared.marketplacePath);
            if (previous === null) return;
            const catalog = parseInstallerJson(previous, 'the personal marketplace');
            if (!object(catalog) || !Array.isArray(catalog.plugins)) {
              throw new InstallerError('The bridge marketplace entry changed externally and was preserved.');
            }
            const removed = [];
            let keep = catalog.plugins;
            for (const legacy of LEGACY_RELEASES) {
              const rows = keep.filter(entry => entry?.name === legacy.plugin);
              if (!rows.length) continue;
              if (rows.length !== 1 || !releasedPersonalRow(rows[0], legacy.plugin) || !legacyLocalStage(homeDir, legacy) || codexConfig({ homeDir, env }).plugins.has(`${legacy.plugin}@${catalog.name}`)) {
                prepared.cleanupPending = true;
                log(`The old personal catalog entry for ${legacy.plugin} was preserved. Review it in Codex before removing it.`);
                continue;
              }
              keep = keep.filter(entry => entry !== rows[0]);
              removed.push(legacy.plugin);
            }
            if (!removed.length) return;
            catalog.plugins = keep;
            const backup = writeJsonAtomic(prepared.marketplacePath, catalog, {
              expectedPrevious: previous,
              saveBackup: !prepared.marketplaceBackup,
              checkParent: checkAgentsParent,
              retryOptions: fileRetryOptions,
            });
            prepared.marketplaceBackup ??= backup;
            log(`Removed old bridge ${removed.length === 1 ? 'entry' : 'entries'} (${removed.join(', ')}) from the personal marketplace`);
          });
        }
      } catch (error) { prepared.cleanupPending = true; log(`Bridge installed; legacy cleanup is incomplete. ${installerMessage(error)}`); }
    }
    if (prepared.claude) log('In Claude CLI, run /reload-plugins and check /mcp. If it warns that the conversation would be re-read, the reload is held: run /reload-plugins --force. In Claude Desktop, fully quit and reopen the app when convenient so its MCP process loads this version.');
    if (prepared.codex) log('Fully quit Codex Desktop, not only its window, and reopen it: until then new tasks still start the old version. Restart terminal Codex sessions when convenient to load updated tools.');
    if (prepared.antigravity) {
      if (prepared.antigravityInPlaceReplaced) {
        log('Antigravity plugin files were updated in place while Antigravity was running. Restart Antigravity (App, IDE, or CLI) and any running antigravity-host.mjs process for the new version to take effect. For inbound Claude/Codex/OpenCode -> Antigravity messaging and list_conversations({ app: "antigravity" }): in Antigravity App, add "sidecars": { "multi-agent-bridge-host": { "enabled": true } } to ~/.gemini/config/config.json and restart; in Antigravity IDE, App, or CLI, start node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from an Antigravity chat shell (outbound sends from Antigravity still work via hooks without a host).');
      } else {
        log('Restart Antigravity (App, IDE, or CLI) or reload its plugins/MCP connection to load Multi-Agent Bridge from ~/.gemini/config/plugins/multi-agent-bridge. For inbound Claude/Codex/OpenCode -> Antigravity messaging and list_conversations({ app: "antigravity" }): in Antigravity App, add "sidecars": { "multi-agent-bridge-host": { "enabled": true } } to ~/.gemini/config/config.json and restart; in Antigravity IDE, App, or CLI, start node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from an Antigravity chat shell (outbound sends from Antigravity still work via hooks without a host).');
      }
    }
    if (prepared.opencode) {
      if (prepared.opencodeInPlaceReplaced) {
        log('OpenCode runtime files were updated in place while OpenCode was running. Quit and reopen OpenCode (TUI, Desktop, Web, or ACP), and run `opencode service restart` if the OpenCode v2 background service is running so the new version takes effect.');
      } else {
        log('Quit and reopen OpenCode (TUI, Desktop, Web, or ACP), and run `opencode service restart` if the OpenCode v2 background service is running so it loads Multi-Agent Bridge.');
      }
    }
    log(`Apps were not restarted.${prepared.claude ? ' Only the exact Claude send tool received a user-level allow rule; other client permissions and policies were not changed.' : ' Client tool permissions and policies were not changed.'}`);
    finishCleanup(prepared, homeDir, env, log, liveUpgrade);
    return prepared;
  };
  const runWithOpenCodeLock = next => {
    if (!selection.opencode) return next();
    // Defer creating <opencodeConfigDir> and its install lock until after read-only preflights succeed,
    // and remove the empty lock/config dir on failure if <opencodeConfigDir> did not exist beforehand.
    const ocConfigDir = opencodeConfigDir(homeDir, env);
    refuseOpenCodeConfigLinks(homeDir, ocConfigDir, env);
    const pluginsDir = path.resolve(homeDir, 'plugins');
    const agConfigDir = antigravityConfigDir(homeDir);
    if ((selection.codex || selection.claude) && samePath(ocConfigDir, pluginsDir)) return next();
    if (selection.antigravity && samePath(ocConfigDir, agConfigDir)) return next();
    const ocLockDir = path.join(ocConfigDir, `.${PLUGIN_NAME}-install-lock`);
    const ocConfigDirExisted = fs.existsSync(ocConfigDir);
    let enteredLock = false;
    try {
      return withInstallerLock(ocLockDir, 'the bridge files in the OpenCode configuration directory', () => {
        enteredLock = true;
        return next();
      });
    } catch (error) {
      if (enteredLock && !ocConfigDirExisted) {
        try { fs.rmdirSync(ocLockDir); } catch {}
        try { fs.rmdirSync(ocConfigDir); } catch {}
      }
      throw error;
    }
  };
  const runWithAntigravityLock = next => {
    if (!selection.antigravity) return next();
    // Defer creating ~/.gemini/config and its install lock until after read-only preflights succeed,
    // and remove empty newly created directories on failure so failed preflights/rollbacks never leave ~/.gemini/config behind.
    const geminiDir = path.resolve(homeDir, '.gemini');
    const agConfigDir = antigravityConfigDir(homeDir);
    refuseLink(geminiDir);
    refuseLink(agConfigDir);
    const agLockDir = path.join(agConfigDir, `.${PLUGIN_NAME}-install-lock`);
    const geminiDirExisted = fs.existsSync(geminiDir);
    const agConfigDirExisted = fs.existsSync(agConfigDir);
    let enteredLock = false;
    try {
      return withInstallerLock(
        agLockDir,
        `the Antigravity plugin files in ~/.gemini/config/plugins and sidecar configuration in ~/.gemini/config/sidecars/${ANTIGRAVITY_SIDECAR_ID}`,
        () => {
          enteredLock = true;
          return next();
        },
      );
    } catch (error) {
      if (enteredLock) {
        if (!agConfigDirExisted) {
          try { fs.rmdirSync(agLockDir); } catch {}
          try { fs.rmdirSync(agConfigDir); } catch {}
        }
        if (!geminiDirExisted) {
          try { fs.rmdirSync(geminiDir); } catch {}
        }
      }
      throw error;
    }
  };
  return runWithAntigravityLock(() => runWithOpenCodeLock(runMutating));
}

// Node resolves the entry module through links (macOS /tmp is /private/tmp), so compare real paths.
if (isMainModule(import.meta.url)) {
  try { await main(); } catch (error) {
    console.error(`Installation failed: ${error.message}`);
    process.exitCode = 1;
  }
}
