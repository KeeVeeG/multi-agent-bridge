import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { beforeWrite, monotonicNow, throwIfStopped } from './call-time.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { defaultStateDir, withStateLockAsync } from './store.mjs';
import { isWindowsSharingError, parseSnapshotJson, syncParentDirSync, waitForSharingRetry } from './state-files.mjs';

const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
// A single body can take six JSON bytes per UTF-8 byte (escaped control characters).
const MAX_OVERFLOW_BYTES = 512 * 1024;
export const MAX_CATALOG_FILES = 4096;
export const MAX_CATALOG_READ_BYTES = 96 * 1024 * 1024;
const catalogLimits = { maxFiles: MAX_CATALOG_FILES, maxBytes: MAX_CATALOG_READ_BYTES };
const keyPattern = /^[a-f0-9]{64}$/;
const appPattern = /^[a-z0-9_-]{1,64}$/;
const directionPattern = /^to_[a-z0-9_-]{1,64}$/;
const overflowName = /^overflow-([a-f0-9]{64})\.json$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const statOptions = { bigint: true };
const sameNode = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameVersion = (a, b) => sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const cacheKey = (paths, file) => `${paths.threadId}\0${paths.app}\0${file}`;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const READ_RETRY_MS = 1000;

function parseLedger(bytes) {
  try { return parseSnapshotJson(utf8.decode(bytes)); }
  catch { throw new Error('Manual bridge ledger contains invalid JSON.'); }
}

export function manualRecordKey(app, sessionId, messageId) {
  return app === 'claude'
    ? hash(JSON.stringify([sessionId, messageId]))
    : hash(JSON.stringify([app, sessionId, messageId]));
}

const validRecordRoute = (paths, key, record) =>
  keyPattern.test(key) && object(record) &&
  (record.app === undefined || typeof record.app === 'string') &&
  (record.app ?? 'claude') === paths.app &&
  typeof record.session_id === 'string' && Boolean(record.session_id.trim()) &&
  Buffer.byteLength(record.session_id) <= 512 &&
  typeof record.message_id === 'string' &&
  manualRecordKey(paths.app, record.session_id, record.message_id) === key;

class SnapshotCache {
  entries = new Map();
  weight = 0;
  constructor(budget, count) { this.budget = budget; this.count = count; }
  readEntry(key, stat, load) {
    let entry = this.entries.get(key);
    if (entry) {
      this.weight -= entry.weight;
      this.entries.delete(key);
    }
    if (!stat) return undefined;
    if (!entry || !sameVersion(stat, entry.stat)) entry = { stat, ...load() };
    this.entries.set(key, entry);
    this.weight += entry.weight;
    while (this.weight > this.budget || this.entries.size > this.count) {
      const oldest = this.entries.keys().next().value;
      this.weight -= this.entries.get(oldest).weight;
      this.entries.delete(oldest);
    }
    return entry;
  }
  read(key, stat, load) {
    return this.readEntry(key, stat, load)?.value;
  }
}

// Keep large texts from evicting compact overflow metadata for other peers.
const ledgers = new SnapshotCache(4 * MAX_LEDGER_BYTES, 32);
const overflowMetadata = new SnapshotCache(16 * 1024 * 1024, 16384);
const bodies = new SnapshotCache(16 * 1024 * 1024, 1024);

export function manualLedgerPaths(stateDir, threadId, ownerKey, app = 'claude', direction = `to_${app}`) {
  if (typeof app !== 'string' || !appPattern.test(app)) throw new Error('Invalid manual bridge application.');
  if (typeof direction !== 'string' || !directionPattern.test(direction)) throw new Error('Invalid manual bridge direction.');
  const state = path.resolve(stateDir || defaultStateDir());
  const manual = path.join(state, 'manual');
  const ownerDirectory = path.join(manual, ownerKey);
  const directory = app === 'claude' ? ownerDirectory : path.join(ownerDirectory, app);
  return { state, manual, ownerDirectory, directory, file: path.join(directory, 'state.json'), threadId, app, direction };
}

function checkDirectories(paths, create = false) {
  const dirs = paths.directory === paths.ownerDirectory
    ? [paths.state, paths.manual, paths.directory]
    : [paths.state, paths.manual, paths.ownerDirectory, paths.directory];
  return dirs.map(directory => {
    if (create) ensureStateDirectory(directory);
    const stat = fs.lstatSync(directory, statOptions);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Manual bridge records require a real local directory.');
    return stat;
  });
}

function findDirectories(paths) {
  try { return checkDirectories(paths); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function assertDirectories(paths, before) {
  const after = findDirectories(paths);
  if (!after || !after.every((stat, i) => sameNode(stat, before[i]))) {
    throw new Error('Manual bridge directories changed during access.');
  }
}

function retryDeadline(budget) {
  if (typeof budget === 'number') return budget;
  if (budget && typeof budget === 'object') {
    return budget.until ??= monotonicNow() + READ_RETRY_MS;
  }
  return monotonicNow() + READ_RETRY_MS;
}

function fileStat(file, maxBytes, retryBudget) {
  let stat;
  let fallback;
  for (;;) {
    try { stat = fs.lstatSync(file, statOptions); break; }
    catch (error) {
      if (error.code === 'ENOENT') return undefined;
      const deadline = retryBudget === undefined
        ? retryDeadline(fallback ??= { until: undefined })
        : retryDeadline(retryBudget);
      if (!waitForSharingRetry(error, deadline)) throw error;
    }
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(maxBytes)) {
    throw new Error('Manual bridge ledger must be a bounded regular file.');
  }
  return stat;
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function retryChanged(until) {
  const remaining = until - monotonicNow();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuffer, 0, 0, Math.min(10, remaining));
  return true;
}

function readJson(paths, directories, file, maxBytes, before, retryBudget) {
  const budget = retryBudget === undefined ? { until: undefined } : retryBudget;
  let expected = before;
  let sawReadChange = false;
  for (;;) {
    try {
      if (!expected) {
        expected = fileStat(file, maxBytes, budget);
        if (!expected) {
          throw Object.assign(new Error('Manual bridge ledger changed while it was read.'), { code: 'STATE_CHANGED', readPhase: true });
        }
      }
      const fd = fs.openSync(file, readFlags);
      try {
        const opened = fs.fstatSync(fd, statOptions);
        if (!opened.isFile() || !sameVersion(opened, expected)) {
          throw Object.assign(new Error('Manual bridge ledger changed while it was opened.'), { code: 'STATE_CHANGED' });
        }
        // Read exactly the opened snapshot, with a bounded guard byte for in-place writers.
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        let size = 0;
        while (size < buffer.length) {
          const count = fs.readSync(fd, buffer, size, buffer.length - size, size);
          if (!count) break;
          size += count;
        }
        const after = fileStat(file, maxBytes, budget);
        if (size !== Number(opened.size) || !after || !sameVersion(after, opened) ||
            !sameVersion(fs.fstatSync(fd, statOptions), opened)) {
          throw Object.assign(new Error('Manual bridge ledger changed while it was read.'), { code: 'STATE_CHANGED', readPhase: true });
        }
        assertDirectories(paths, directories);
        return { value: parseLedger(buffer.subarray(0, size)), stat: after };
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error?.readPhase) sawReadChange = true;
      const changed = error?.code === 'STATE_CHANGED' || error?.code === 'ENOENT';
      const retryUntil = (changed || isWindowsSharingError(error)) ? retryDeadline(budget) : 0;
      if ((changed && retryChanged(retryUntil)) || waitForSharingRetry(error, retryUntil)) {
        expected = undefined;
        continue;
      }
      if (sawReadChange && error?.code === 'STATE_CHANGED') {
        throw Object.assign(new Error('Manual bridge ledger changed while it was read.'), { code: 'STATE_CHANGED' });
      }
      throw error;
    }
  }
}

function readLedger(paths, directories, cached = false, retryBudget, preStat) {
  const { file, threadId, app } = paths;
  const stat = preStat !== undefined ? preStat : fileStat(file, MAX_LEDGER_BYTES, retryBudget);
  const load = () => {
    const { value, stat: verified } = readJson(paths, directories, file, MAX_LEDGER_BYTES, stat, retryBudget);
    if (!object(value) || value.schemaVersion !== 1 || value.owner_thread_id !== threadId ||
        (value.app !== undefined && typeof value.app !== 'string') || (value.app ?? 'claude') !== app ||
        !object(value.records)) {
      throw new Error('Manual bridge records have an invalid owner or format.');
    }
    return { value, stat: verified, weight: Number(verified.size) };
  };
  return (cached ? ledgers.read(cacheKey(paths, file), stat, load) : stat && load().value) ??
    { schemaVersion: 1, owner_thread_id: threadId, ...(app !== 'claude' ? { app } : {}), records: {} };
}

const overflowFile = (paths, key) => path.join(paths.directory, `overflow-${key}.json`);
const bodyFile = (paths, key) => path.join(paths.directory, `body-${key}.json`);

function readOverflowEntry(paths, directories, file, stat, cached = false, retryBudget) {
  const load = () => {
    const { value, stat: verified } = readJson(paths, directories, file, MAX_OVERFLOW_BYTES, stat, retryBudget);
    if (!object(value) || value.schemaVersion !== 1 || value.owner_thread_id !== paths.threadId ||
        (value.app !== undefined && typeof value.app !== 'string') || (value.app ?? 'claude') !== paths.app ||
        !object(value.record) || (value.record.app !== undefined && typeof value.record.app !== 'string') ||
        (value.record.app ?? 'claude') !== paths.app) {
      throw new Error('Manual bridge overflow has an invalid owner or format.');
    }
    return { value: { ...value.record, overflow: true }, stat: verified, weight: Number(verified.size) };
  };
  return cached ? bodies.readEntry(cacheKey(paths, file), stat, load) : stat && load();
}

function readOverflow(paths, directories, file, stat, cached = false, retryBudget) {
  return readOverflowEntry(paths, directories, file, stat, cached, retryBudget)?.value;
}

function matchesMessage(paths, key, record, message) {
  return typeof message === 'string' && message.isWellFormed() && message.trim() && !message.includes('\0') &&
    Buffer.byteLength(message) <= 65536 && typeof record.session_id === 'string' && Buffer.byteLength(record.session_id) <= 512 &&
    typeof record.message_id === 'string' && (record.app ?? 'claude') === paths.app &&
    manualRecordKey(paths.app, record.session_id, record.message_id) === key &&
    hash(JSON.stringify({ direction: paths.direction, message, route: {
      from: { kind: 'codex', id: paths.threadId }, to: { kind: paths.app, id: record.session_id },
    } })) === record.fingerprint;
}

function readBody(paths, directories, key, record, probe = {}) {
  if (!object(record) || !keyPattern.test(key)) return undefined;
  try {
    const file = bodyFile(paths, key);
    const stat = fileStat(file, MAX_OVERFLOW_BYTES, probe);
    const body = bodies.read(cacheKey(paths, file), stat, () => {
      const { value, stat: verified } = readJson(paths, directories, file, MAX_OVERFLOW_BYTES, stat, probe);
      return { value, stat: verified, weight: Number(verified.size) };
    });
    if (body?.schemaVersion === 1 && body.owner_thread_id === paths.threadId &&
        (body.app ?? 'claude') === paths.app && body.fingerprint === record.fingerprint &&
        matchesMessage(paths, key, record, body.message)) return body.message;
  } catch (error) {
    if (probe.deferSharing && (isWindowsSharingError(error) || error?.code === 'STATE_CHANGED')) throw error;
    // Supplemental text must not make a claim unreadable or authorize new transport.
  }
  return undefined;
}

async function replaceJson(paths, directories, file, text, signal) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (signal) beforeWrite(signal);
    assertDirectories(paths, directories);
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    const until = monotonicNow() + 1000;
    for (;;) {
      if (signal) beforeWrite(signal);
      assertDirectories(paths, directories);
      try { fs.renameSync(temporary, file); break; }
      catch (error) {
        const remaining = until - monotonicNow();
        if (!isWindowsSharingError(error) || remaining <= 0) throw error;
        try { await wait(Math.min(25, remaining), undefined, { signal }); }
        catch (error) { throwIfStopped(signal); throw error; }
      }
    }
    syncParentDirSync(file);
  } finally {
    // Temp cleanup cannot turn a committed rename into a failed receipt, or mask the original failure.
    try { fs.unlinkSync(temporary); } catch {}
  }
}

async function saveBody(paths, directories, key, record, signal) {
  if (!matchesMessage(paths, key, record, record.message)) throw new Error('Saved manual message does not match its delivery entry.');
  if (readBody(paths, directories, key, record) === record.message) return;
  const text = JSON.stringify({ schemaVersion: 1, owner_thread_id: paths.threadId,
    ...(paths.app !== 'claude' ? { app: paths.app } : {}),
    fingerprint: record.fingerprint, message: record.message }) + '\n';
  if (Buffer.byteLength(text) > MAX_OVERFLOW_BYTES) throw new Error('Saved manual message exceeds its size limit.');
  await replaceJson(paths, directories, bodyFile(paths, key), text, signal);
}

function withBody(paths, directories, key, record) {
  const message = record?.message === undefined ? readBody(paths, directories, key, record) : undefined;
  return message === undefined ? record : { ...record, message };
}

export function readManualEntry(paths, key) {
  if (!keyPattern.test(key)) throw new Error('Invalid manual bridge record key.');
  const directories = findDirectories(paths);
  if (!directories) return {};
  const file = overflowFile(paths, key);
  const overflow = readOverflow(paths, directories, file, fileStat(file, MAX_OVERFLOW_BYTES), true);
  const legacy = readLedger(paths, directories, true).records[key];
  const record = withBody(paths, directories, key, overflow ?? legacy);
  assertDirectories(paths, directories);
  return { record, ...(overflow ? { legacy } : {}) };
}

// Reopen and verify the whole entry after a transient sharing violation. Keep
// the cold index scan asynchronous so cancellation can interrupt a blocked read.
async function readIndexEntry(file) {
  const stat = await fs.promises.lstat(file, statOptions);
  if (!stat.isFile() || stat.size > BigInt(MAX_OVERFLOW_BYTES)) throw new Error('Invalid overflow file.');
  const handle = await fs.promises.open(file, readFlags);
  try {
    if (!sameVersion(stat, await handle.stat(statOptions))) throw Object.assign(new Error('Overflow file changed.'), { code: 'STATE_CHANGED' });
    const buffer = Buffer.alloc(Number(stat.size) + 1); let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used); if (!bytesRead) break; used += bytesRead;
    }
    if (used !== Number(stat.size) || !sameVersion(stat, await handle.stat(statOptions))) throw Object.assign(new Error('Overflow file changed.'), { code: 'STATE_CHANGED' });
    return parseLedger(buffer.subarray(0, used));
  } finally { await handle.close(); }
}

function sameOverflowSet(expected, directory) {
  let matched = 0;
  for (const name of fs.readdirSync(directory)) {
    if (!overflowName.test(name)) continue;
    if (!expected.has(name)) return false;
    matched++;
  }
  return matched === expected.size;
}

// The key binds peer + message ID. A change to mutable receipt fields cannot move a
// valid file to another peer. Cache only that membership, not its status or body.
const peerIndexes = new Map();
async function selectedOverflow(paths, sessionId, signal, read) {
  const before = findDirectories(paths);
  if (!before) return { names: [], verify: () => { if (findDirectories(paths)) throw new Error('Manual directory changed.'); } };
  const generation = before.at(-1);
  const current = new Set();
  let count = 0;
  for await (const entry of await fs.promises.opendir(paths.directory)) {
    const key = overflowName.exec(entry.name)?.[1];
    if (!key) continue;
    throwIfStopped(signal);
    if (++count > 100000) throw new Error('Manual history index exceeds the safe read limit.');
    current.add(entry.name);
  }
  const verify = () => {
    throwIfStopped(signal);
    assertDirectories(paths, before);
    if (!sameOverflowSet(current, paths.directory)) throw new Error('Manual directory changed.');
  };
  const indexKey = `${paths.app}\0${paths.directory}`;
  let index = peerIndexes.get(indexKey);
  const known = index && index.threadId === paths.threadId && sameNode(generation, index.node) ? index.files : null;
  let unchanged = Boolean(known && known.size === current.size);
  if (unchanged) {
    for (const name of current) {
      if (!known.has(name)) { unchanged = false; break; }
    }
  }
  if (!unchanged) {
    const files = new Map();
    const peers = new Map();
    for (const name of current) {
      let peer = known?.get(name);
      if (peer === undefined) {
        throwIfStopped(signal);
        const key = overflowName.exec(name)[1];
        const value = await read(() => readIndexEntry(path.join(paths.directory, name)));
        const id = value?.record?.message_id;
        peer = value?.record?.session_id;
        if (value?.schemaVersion !== 1 || value.owner_thread_id !== paths.threadId ||
            (value.app ?? 'claude') !== paths.app || (value?.record?.app ?? 'claude') !== paths.app ||
            typeof peer !== 'string' || !peer.trim() || Buffer.byteLength(peer) > 512 ||
            typeof id !== 'string' || manualRecordKey(paths.app, peer, id) !== key) throw new Error('Invalid overflow routing metadata.');
      }
      files.set(name, peer);
      if (!peers.has(peer)) peers.set(peer, []);
      peers.get(peer).push(name);
    }
    verify();
    index = { threadId: paths.threadId, node: generation, files, peers };
    peerIndexes.delete(indexKey);
    peerIndexes.set(indexKey, index);
    if (peerIndexes.size > 4) peerIndexes.delete(peerIndexes.keys().next().value);
  } else {
    assertDirectories(paths, before);
    peerIndexes.delete(indexKey);
    peerIndexes.set(indexKey, index);
  }
  return { names: index.peers.get(sessionId) ?? [], verify };
}

// The index, selected metadata and both body formats share a single retry window.
// Zero disables blocking waits inside every synchronous probe, including path rechecks.
function pageReader(signal) {
  const probe = { until: 0, deferSharing: true };
  let until;
  return async load => {
    for (;;) {
      throwIfStopped(signal);
      try { return await load(probe); }
      catch (error) {
        throwIfStopped(signal);
        if (!probe.deferSharing || !(isWindowsSharingError(error) || error?.code === 'STATE_CHANGED')) throw error;
        const remaining = (until ??= monotonicNow() + READ_RETRY_MS) - monotonicNow();
        if (remaining <= 0) { probe.deferSharing = false; continue; }
        try { await wait(Math.min(25, remaining), undefined, { signal }); }
        catch (error) { throwIfStopped(signal); throw error; }
      }
    }
  };
}

export function createManualCatalogBudget({ maxFiles = catalogLimits.maxFiles, maxBytes = catalogLimits.maxBytes } = {}) {
  return {
    remainingFiles: maxFiles,
    remainingBytes: maxBytes,
    maxDirEntries: Math.max(100_000, Math.max(0, maxFiles) * 4 + 1024),
  };
}

export async function visitManualPage(paths, sessionId, signal, visit) {
  const read = pageReader(signal);
  const { names, verify } = await selectedOverflow(paths, sessionId, signal, read);
  const readers = await read(probe => entryReaders(paths, sessionId, names, probe));
  for (const load of readers) {
    const entry = await read(load);
    if (!entry) continue;
    const loadMessage = visit(entry);
    if (loadMessage) await read(loadMessage);
  }
  verify();
}

export async function visitManualRecords(paths, {
  sessionId,
  signal,
  maxFiles = catalogLimits.maxFiles,
  maxBytes = catalogLimits.maxBytes,
  budget,
} = {}, visit) {
  throwIfStopped(signal);
  const read = pageReader(signal);
  const directories = await read(() => findDirectories(paths));
  if (!directories) return { incomplete: false };
  const scanBudget = budget ?? createManualCatalogBudget({ maxFiles, maxBytes });
  let incomplete = false;
  let ledgerHitLimit = false;
  const ledger = await read(probe => {
    const stat = fileStat(paths.file, MAX_LEDGER_BYTES, probe);
    if (!stat) {
      return { schemaVersion: 1, owner_thread_id: paths.threadId, ...(paths.app !== 'claude' ? { app: paths.app } : {}), records: {} };
    }
    const keyStr = cacheKey(paths, paths.file);
    const cached = ledgers.entries.get(keyStr);
    const isWarm = Boolean(cached && sameVersion(stat, cached.stat));
    const size = Number(stat.size);
    if (!isWarm && size > scanBudget.remainingBytes) {
      ledgerHitLimit = true;
      return null;
    }
    const loaded = readLedger(paths, directories, true, probe, stat);
    if (!isWarm) scanBudget.remainingBytes = Math.max(0, scanBudget.remainingBytes - size);
    return loaded;
  });
  if (ledgerHitLimit || !ledger) {
    throwIfStopped(signal);
    assertDirectories(paths, directories);
    return { incomplete: true };
  }
  const records = ledger.records;
  const overflowKeys = new Set();
  let dirEntries = 0;
  const maxDirEntries = scanBudget.maxDirEntries ?? Math.max(100_000, Math.max(0, maxFiles) * 4 + 1024);
  const dir = await read(() => fs.promises.opendir(paths.directory));
  for await (const dirent of dir) {
    throwIfStopped(signal);
    if (++dirEntries > maxDirEntries) {
      incomplete = true;
      break;
    }
    const key = overflowName.exec(dirent.name)?.[1];
    if (!key) continue;
    if (scanBudget.remainingFiles <= 0) {
      incomplete = true;
      break;
    }
    scanBudget.remainingFiles--;
    const file = path.join(paths.directory, dirent.name);
    let hitByteLimit = false;
    const entry = await read(probe => {
      const stat = fileStat(file, MAX_OVERFLOW_BYTES, probe);
      if (!stat) return undefined;
      const size = Number(stat.size);
      const keyStr = cacheKey(paths, file);
      const cached = overflowMetadata.entries.get(keyStr);
      const isWarm = Boolean(cached && sameVersion(stat, cached.stat));
      if (!isWarm && size > scanBudget.remainingBytes) {
        hitByteLimit = true;
        return undefined;
      }
      const metaEntry = overflowMetadata.readEntry(keyStr, stat, () => {
        const loaded = readOverflowEntry(paths, directories, file, stat, true, probe);
        scanBudget.remainingBytes = Math.max(0, scanBudget.remainingBytes - Number(loaded.stat.size));
        const { message, ...record } = loaded.value;
        return { value: { record, embedded: message !== undefined }, stat: loaded.stat, weight: Buffer.byteLength(JSON.stringify(record)) };
      });
      if (!metaEntry) return undefined;
      const { value: metadata, stat: verifiedStat } = metaEntry;
      overflowKeys.add(key);
      const { record, embedded } = metadata;
      if (sessionId !== undefined && validRecordRoute(paths, key, record) && record.session_id !== sessionId) return undefined;
      const legacy = records[key];
      return [key, record, legacy, bodyProbe => {
        if (embedded) {
          const current = fileStat(file, MAX_OVERFLOW_BYTES, bodyProbe);
          if (!current || !sameVersion(current, verifiedStat)) throw new Error('Manual bridge overflow changed during access.');
          return readOverflow(paths, directories, file, current, true, bodyProbe).message;
        }
        return readBody(paths, directories, key, record, bodyProbe) ??
          (legacy?.fingerprint === record.fingerprint ? legacy.message : undefined);
      }];
    });
    if (hitByteLimit) {
      incomplete = true;
      break;
    }
    if (!entry) continue;
    const loadMessage = visit(entry);
    if (loadMessage) await read(loadMessage);
  }
  for (const [key, record] of Object.entries(records)) {
    throwIfStopped(signal);
    if (!overflowKeys.has(key) && (sessionId === undefined || !validRecordRoute(paths, key, record) || record.session_id === sessionId)) {
      const loadMessage = visit([key, record, undefined, probe => record?.message === undefined ? readBody(paths, directories, key, record, probe) : record.message]);
      if (loadMessage) await read(loadMessage);
    }
  }
  throwIfStopped(signal);
  assertDirectories(paths, directories);
  return { incomplete };
}

export function* readManualEntries(paths, sessionId) {
  for (const load of entryReaders(paths, sessionId)) {
    const entry = load();
    if (entry) yield entry;
  }
}

function entryReaders(paths, sessionId, names, retryBudget) {
  const directories = findDirectories(paths);
  if (!directories) return [];
  const records = readLedger(paths, directories, true, retryBudget).records;
  return readersForSnapshot(paths, directories, records, sessionId, names);
}

function* readersForSnapshot(paths, directories, records, sessionId, names) {
  const overflowKeys = new Set();
  // Lazy retry budget initialized on first contention/change failure so cold I/O > 1 s does not disable retries.
  const bulk = { until: undefined };
  for (const name of names ?? fs.readdirSync(paths.directory)) {
    const key = overflowName.exec(name)?.[1];
    if (!key) continue;
    const file = path.join(paths.directory, name);
    yield (probe = bulk) => {
      const stat = fileStat(file, MAX_OVERFLOW_BYTES, probe);
      const metaEntry = overflowMetadata.readEntry(cacheKey(paths, file), stat, () => {
        const entry = readOverflowEntry(paths, directories, file, stat, true, probe);
        const { message, ...record } = entry.value;
        return { value: { record, embedded: message !== undefined }, stat: entry.stat, weight: Buffer.byteLength(JSON.stringify(record)) };
      });
      if (!metaEntry) return;
      const { value: metadata, stat: verifiedStat } = metaEntry;
      overflowKeys.add(key);
      const { record, embedded } = metadata;
      if (sessionId !== undefined && validRecordRoute(paths, key, record) && record.session_id !== sessionId) return;
      const legacy = records[key];
      return [key, record, legacy, (bodyProbe = bulk) => {
        if (embedded) {
          const current = fileStat(file, MAX_OVERFLOW_BYTES, bodyProbe);
          if (!current || !sameVersion(current, verifiedStat)) throw new Error('Manual bridge overflow changed during access.');
          return readOverflow(paths, directories, file, current, true, bodyProbe).message;
        }
        return readBody(paths, directories, key, record, bodyProbe) ??
          (legacy?.fingerprint === record.fingerprint ? legacy.message : undefined);
      }];
    };
  }
  for (const [key, record] of Object.entries(records)) {
    if (!overflowKeys.has(key) && (sessionId === undefined || !validRecordRoute(paths, key, record) || record.session_id === sessionId)) {
      yield () => [key, record, undefined, (probe = bulk) => record?.message === undefined ? readBody(paths, directories, key, record, probe) : record.message];
    }
  }
  assertDirectories(paths, directories);
}

/** Old writers synchronize on this same owner directory. Never move an existing v1
 * key out of state.json: it may contain an old writer's notice claim. A body by
 * itself represents no attempt. Only the v1 representation can authorize a notice. */
export async function updateManualEntry(paths, key, edit, { signal, create = true, onOverflow, settle = false } = {}) {
  throwIfStopped(signal);
  if (!keyPattern.test(key)) throw new Error('Invalid manual bridge record key.');
  const directories = checkDirectories(paths, create);
  return await withStateLockAsync(paths.directory, async () => {
    if (signal) beforeWrite(signal);
    assertDirectories(paths, directories);
    const file = overflowFile(paths, key);
    const overflow = readOverflow(paths, directories, file, fileStat(file, MAX_OVERFLOW_BYTES));
    const ledger = overflow ? undefined : readLedger(paths, directories);
    const previous = overflow ?? ledger.records[key];
    const hydrated = withBody(paths, directories, key, previous);
    const record = await edit(object(hydrated) ? { ...hydrated } : hydrated);
    assertDirectories(paths, directories);
    if (!record || JSON.stringify(record) === JSON.stringify(hydrated)) return record;
    const { message, ...compact } = record;
    let overflowRecord = compact;
    // Save exact text first. A failure here spends neither the primary ID nor
    // the notice slot; a failure after this leaves an inert, reusable body.
    if (message !== undefined && (previous?.message !== undefined || message !== hydrated?.message)) {
      await saveBody(paths, directories, key, record, signal);
    }
    if (ledger) {
      ledger.records[key] = compact;
      let text = JSON.stringify(ledger, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_LEDGER_BYTES) {
        // Earlier builds embedded text in v1 rows. Make room without dropping
        // their claims or publishing a row until every detached body is saved.
        for (const [oldKey, old] of Object.entries(ledger.records)) {
          if (old?.message === undefined) continue;
          await saveBody(paths, directories, oldKey, old, signal);
          delete old.message;
        }
        text = JSON.stringify(ledger, null, 2) + '\n';
      }
      // Keep the old writers' pretty-printed limit for new reservations. Compact
      // only when settling an existing key and no pretty-printed receipt fits.
      if (previous && Buffer.byteLength(text) > MAX_LEDGER_BYTES) text = JSON.stringify(ledger) + '\n';
      if (Buffer.byteLength(text) <= MAX_LEDGER_BYTES) {
        await replaceJson(paths, directories, paths.file, text, signal);
        return record;
      }
      if (previous || !onOverflow) throw new Error('Manual receipt did not fit the existing state. Free space and retry recording the outcome.');
      onOverflow(record);
      overflowRecord = { ...record };
      delete overflowRecord.message;
    }
    const text = JSON.stringify({ schemaVersion: 1, owner_thread_id: paths.threadId,
      ...(paths.app !== 'claude' ? { app: paths.app } : {}),
      record: overflowRecord }) + '\n';
    if (Buffer.byteLength(text) > MAX_OVERFLOW_BYTES) throw new Error('Manual receipt exceeds its size limit.');
    await replaceJson(paths, directories, file, text, signal);
    peerIndexes.delete(`${paths.app}\0${paths.directory}`);
    return record;
  }, { signal, settle });
}

/** For tests of manual catalog scan limits only. */
export const testing = { catalogLimits };
