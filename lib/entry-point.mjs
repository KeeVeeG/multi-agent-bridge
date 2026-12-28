import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Node can keep the link spelling in import.meta.url under --preserve-symlinks-main.
export function isMainModule(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    const resolveReal = fs.realpathSync.native ?? fs.realpathSync;
    const entryPath = normalizeWindowsDevicePath(resolveReal(entry));
    const modulePath = normalizeWindowsDevicePath(resolveReal(fileURLToPath(moduleUrl)));
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

export function normalizeWindowsDevicePath(targetPath) {
  if (typeof targetPath !== 'string') return targetPath;
  if (/^\\\\\?\\UNC\\/i.test(targetPath)) return `\\\\${targetPath.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:/.test(targetPath)) return targetPath.slice(4);
  return targetPath;
}

// Known plugin subdirectories whose directory handles would block atomic plugin
// swaps on Windows. Unrelated subdirectories (for example `work/` fixtures in a
// source checkout) are intentionally left untouched.
const PLUGIN_OWNED_SUBDIRS = new Set(['scripts', 'hooks', 'sidecars', 'lib', 'config', 'skills', 'ui', 'assets', 'docs', '.claude-plugin', '.codex-plugin']);

// On Windows, a host that launches a plugin script with cwd inside the plugin folder
// (or a known plugin subdirectory) holds a non-shareable rename lock (EBUSY) on that
// folder tree for the process lifetime. Move cwd to the drive root once at startup so
// future atomic plugin swaps succeed, while never changing unrelated working directories.
export function releaseOwnCwd(moduleUrl) {
  if (process.platform !== 'win32') return;
  try {
    const resolveReal = fs.realpathSync.native ?? fs.realpathSync;
    const pluginRoot = normalizeWindowsDevicePath(resolveReal(fileURLToPath(new URL('..', moduleUrl))));
    const cwd = normalizeWindowsDevicePath(resolveReal(process.cwd()));
    const relative = path.relative(pluginRoot.toLowerCase(), cwd.toLowerCase());
    const topSegment = relative ? relative.split(path.sep)[0] : '';
    const insidePlugin = relative === '' ||
      (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && PLUGIN_OWNED_SUBDIRS.has(topSegment));
    if (insidePlugin) {
      const driveRoot = path.parse(pluginRoot).root;
      if (driveRoot && cwd.toLowerCase() !== driveRoot.toLowerCase()) {
        process.chdir(driveRoot);
      }
    }
  } catch { /* best-effort; never block startup */ }
}
