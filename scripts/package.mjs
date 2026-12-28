#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { isMainModule } from '../lib/entry-point.mjs';
import { waitForSharingRetry } from '../lib/state-files.mjs';
import { PLUGIN_NAME, PORTABLE_RUNTIME_FILES, assertGeneratedTarget, checkManifests, nativeBundleEntries, runtimePackageJson } from './manifests.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogName = 'keeveeg';
const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
const crc32 = data => {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
};
const json = value => JSON.stringify(value, null, 2) + '\n';

function safeChild(parent, relative) {
  const result = path.resolve(parent, relative);
  const rel = path.relative(parent, result);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('Package path escapes its root');
  return result;
}

function withSharingRetry(operation) {
  const until = performance.now() + 1000;
  for (;;) {
    try { return operation(); }
    catch (error) { if (!waitForSharingRetry(error, until)) throw error; }
  }
}

function put(file, data) {
  withSharingRetry(() => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  });
}

function entriesFrom(directory, prefix = '') {
  const entries = [];
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) throw new Error('Release packages cannot contain symbolic links');
    if (item.isDirectory()) entries.push(...entriesFrom(path.join(directory, item.name), relative));
    else if (item.isFile()) entries.push({ name: relative, data: fs.readFileSync(path.join(directory, item.name)) });
    else throw new Error('Unsupported package entry');
  }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// Deterministic ZIP32 with stored entries. No external archiver or package is required.
export function zipEntries(entries) {
  const localParts = [], directoryParts = [];
  const seen = new Set();
  let offset = 0;
  if (entries.length > 65535) throw new Error('Too many ZIP entries');
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !entry.name || /[\\\r\n\0:]/.test(entry.name) ||
        entry.name.startsWith('/') || entry.name.split('/').some(part => !part || part === '.' || part === '..') || seen.has(entry.name)) {
      throw new Error('ZIP entries require unique, safe relative paths.');
    }
    seen.add(entry.name);
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    if (name.length > 65535 || data.length >= 0xffffffff) throw new Error('ZIP entry is too large');
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(33, 12); // 1980-01-01, a fixed reproducible timestamp.
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    localParts.push(header, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(33, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directoryParts.push(central, name);
    offset += header.length + name.length + data.length;
    if (offset >= 0xffffffff) throw new Error('ZIP archive exceeds the ZIP32 size limit');
  }
  const centralDirectory = Buffer.concat(directoryParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

class PackageRollbackError extends AggregateError {}

// The marketplace is already staged. Finish every file before moving any live output.
export function publishPackageOutputs(destination, staging, files) {
  const names = [...files.map(file => file.name), 'marketplace'];
  for (const name of names) {
    assertGeneratedTarget(safeChild(destination, name), { directory: name === 'marketplace' });
  }
  for (const { name, data } of files) put(safeChild(staging, name), data);

  const undo = [];
  function move(from, to) {
    withSharingRetry(() => fs.renameSync(from, to));
    undo.push(() => withSharingRetry(() => fs.renameSync(to, from)));
  }
  try {
    for (const name of names) {
      const target = safeChild(destination, name);
      if (fs.existsSync(target)) {
        // As before, keep the old unpacked marketplace after a successful build.
        const previous = name === 'marketplace'
          ? safeChild(destination, `.previous-marketplace-${randomUUID()}`)
          : safeChild(staging, `.previous-${name}`);
        move(target, previous);
      }
      move(safeChild(staging, name), target);
    }
  } catch (error) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length) {
      throw new PackageRollbackError([error, ...failures],
        'Could not restore every package output. Staging and previous marketplace backups were retained.');
    }
    throw error;
  }
}

export function buildPackages({ sourceRoot = root, outputDir = path.join(root, 'dist') } = {}) {
  const source = fs.realpathSync(sourceRoot);
  const destination = path.resolve(outputDir);
  const bundle = checkManifests(source);
  if (bundle.native) throw new Error('Build release packages from a clean source checkout, not the native runtime.');
  const version = bundle.manifest.version;
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('Release version must not contain a local build suffix');
  assertGeneratedTarget(destination, { directory: true });
  fs.mkdirSync(destination, { recursive: true });
  const temp = safeChild(destination, `.package-${randomUUID()}`);
  const marketplaceSource = path.join(temp, 'marketplace');
  const plugin = path.join(marketplaceSource, 'plugins', PLUGIN_NAME);
  const portable = path.join(temp, 'portable');
  let keepStaging = false;
  let buildFailed = false;
  try {
    for (const entry of nativeBundleEntries(bundle)) put(safeChild(plugin, entry.name), entry.data);
    for (const relative of PORTABLE_RUNTIME_FILES) {
      const filename = safeChild(source, relative);
      const real = fs.realpathSync(filename);
      const realRelative = path.relative(source, real);
      if (!fs.lstatSync(filename).isFile() || !realRelative || realRelative === '..' ||
          realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error(`Invalid runtime entry: ${relative}`);
      put(safeChild(portable, relative), relative === 'package.json'
        ? json(runtimePackageJson(bundle.packageJson)) : fs.readFileSync(filename));
    }
    const codexCatalog = { name: catalogName, interface: { displayName: 'Multi-Agent Bridge' }, plugins: [{
      name: PLUGIN_NAME, source: { source: 'local', path: `./plugins/${PLUGIN_NAME}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity',
    }] };
    const claudeCatalog = { name: catalogName, owner: { name: 'KeeVeeG' },
      description: bundle.manifest.description,
      plugins: [{ name: PLUGIN_NAME, source: `./plugins/${PLUGIN_NAME}` }],
    };
    put(path.join(marketplaceSource, '.agents', 'plugins', 'marketplace.json'), json(codexCatalog));
    put(path.join(marketplaceSource, '.claude-plugin', 'marketplace.json'), json(claudeCatalog));
    const pluginName = `${bundle.packageJson.name}-${version}.zip`;
    const marketplaceName = `${bundle.packageJson.name}-marketplace-${version}.zip`;
    const portableName = `${bundle.packageJson.name}-portable-${version}.zip`;
    const pluginEntries = entriesFrom(plugin);
    const archives = [
      { name: pluginName, data: zipEntries(pluginEntries) },
      { name: marketplaceName, data: zipEntries(entriesFrom(marketplaceSource)) },
      { name: portableName, data: zipEntries(entriesFrom(portable)) },
    ];
    const marketplace = path.join(destination, 'marketplace');
    const sums = archives.map(a => `${createHash('sha256').update(a.data).digest('hex')}  ${a.name}`).join('\n') + '\n';
    publishPackageOutputs(destination, temp, [...archives, { name: 'SHA256SUMS', data: sums }]);
    return { version, archives: archives.map(a => path.join(destination, a.name)), marketplace,
      sha256: path.join(destination, 'SHA256SUMS'), entries: pluginEntries.length };
  } catch (error) {
    buildFailed = true;
    keepStaging = error instanceof PackageRollbackError;
    throw error;
  } finally {
    if (!keepStaging) {
      const stat = fs.lstatSync(temp, { throwIfNoEntry: false });
      if (stat) {
        if (stat.isSymbolicLink()) throw new Error('Unsafe package cleanup target');
        const resolved = fs.realpathSync(temp);
        if (path.dirname(resolved) !== fs.realpathSync(destination) || !path.basename(resolved).startsWith('.package-')) {
          throw new Error('Unsafe package cleanup target');
        }
        if (buildFailed) {
          try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
          catch { /* do not mask the original build error */ }
        } else {
          fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    }
  }
}

if (isMainModule(import.meta.url)) {
  try { console.log(JSON.stringify(buildPackages(), null, 2)); }
  catch (error) { console.error(error.code ? 'Could not read or write release files.' : error.message); process.exitCode = 1; }
}
