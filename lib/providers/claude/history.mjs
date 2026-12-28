import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { verifiedClaudeSessions } from './sessions.mjs';
import { listBridgeContacts, validateHistoryOwner, validateClaudeHistoryId } from '../../bridge-history.mjs';
import { CALL_DEADLINE_MS, remainingMs, throwIfAborted, throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';

export const PUBLIC_CLAUDE_CATALOG_WARNINGS = new Set([
  'Some Claude custom title metadata was unreadable or unsafe; a fallback title is shown.',
  'Some Claude conversation metadata was unreadable or unsafe and was skipped. Check read access, then retry.',
  'Some Claude inboxes could not be verified.',
  'Some live Claude session identifiers are unsupported.',
  'The live Claude session registry could not be read.',
  'The Claude project metadata directory changed during the read; native metadata was skipped. Refresh to retry.',
  'The Claude project metadata directory could not be verified; native metadata was skipped. Check read access, then retry.',
  'Some Claude project metadata directories changed during the read and were skipped. Refresh to retry.',
  'Some Claude project metadata directories could not be verified. Check read access, then retry.',
]);

const MAX_PROJECTS = 256;
const PROJECT_WINDOW = 4;
const MAX_HISTORY_FILES = 4096;
const MAX_CACHE_ENTRIES = 4096;
const WINDOW_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_EPOCH_MS = 8.64e15;
const metadataCache = new Map();
const UUID_FILE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.jsonl$/i;

function validEpochMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const truncated = Math.trunc(value);
  return truncated >= 0 && truncated <= MAX_EPOCH_MS ? (truncated || 0) : null;
}

function sameStatTuple(left, right) {
  return Boolean(
    left && right &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs,
  );
}

function cacheSet(key, record) {
  if (metadataCache.has(key)) {
    metadataCache.delete(key);
  } else if (metadataCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest !== undefined) metadataCache.delete(oldest);
  }
  metadataCache.set(key, record);
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const cleanText = value => typeof value === 'string' && !/[\r\n\0]/.test(value) ? value.trim().toWellFormed() : '';
function safeText(value, maximum = 512) {
  const text = cleanText(value);
  if (text.length <= maximum) return text;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > maximum) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}
const metadataError = code => Object.assign(new Error(code), { code });
const directoryWarnings = {
  root: {
    changed: 'The Claude project metadata directory changed during the read; native metadata was skipped. Refresh to retry.',
    unavailable: 'The Claude project metadata directory could not be verified; native metadata was skipped. Check read access, then retry.',
  },
  project: {
    changed: 'Some Claude project metadata directories changed during the read and were skipped. Refresh to retry.',
    unavailable: 'Some Claude project metadata directories could not be verified. Check read access, then retry.',
  },
};
const directoryWarning = (error, scope) => directoryWarnings[scope][error.code === 'DIRECTORY_CHANGED' ? 'changed' : 'unavailable'];

function checkCancellation(signal) {
  if (signal?.reason?.code === 'BRIDGE_DEADLINE' || signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY' || (!signal?.aborted && remainingMs(signal) <= 0)) {
    throwIfStopped(signal);
  }
  throwIfAborted(signal, 'Claude catalog request was cancelled.');
}

function contained(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function directoryIdentity(directory, parent) {
  if (parent) await verifyDirectory(parent);
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid metadata directory');
  const realPath = await fs.realpath(directory);
  if (parent && !contained(parent.realPath, realPath)) throw new Error('Metadata directory escapes its parent');
  const identity = { directory, realPath, dev: stat.dev, ino: stat.ino, parent };
  await verifyDirectory(identity);
  return identity;
}

async function verifyDirectory(identity) {
  if (identity.parent) await verifyDirectory(identity.parent);
  try {
    const stat = await fs.lstat(identity.directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino ||
        await fs.realpath(identity.directory) !== identity.realPath ||
        (identity.parent && !contained(identity.parent.realPath, identity.realPath))) throw metadataError('DIRECTORY_CHANGED');
  } catch (error) {
    if (error.code === 'DIRECTORY_CHANGED' || error.code === 'DIRECTORY_UNAVAILABLE') throw error;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw metadataError('DIRECTORY_CHANGED');
    throw metadataError('DIRECTORY_UNAVAILABLE');
  }
}

async function verifyFileLocation(file, directory) {
  await verifyDirectory(directory);
  const realPath = await fs.realpath(file);
  if (!contained(directory.realPath, realPath)) throw new Error('Metadata file escapes its directory');
  return realPath;
}

async function readMetadataWindow(handle, size, offset, budget, totalSize) {
  const boundaryBytes = offset > 0 ? 1 : 0;
  if (size + boundaryBytes > budget.remaining) throw new Error('Metadata scan limit reached');
  budget.remaining -= size + boundaryBytes;
  const buffer = Buffer.alloc(size + boundaryBytes);
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset - boundaryBytes + read);
    if (!bytesRead) throw metadataError('FILE_CHANGED');
    read += bytesRead;
  }
  const startsAtBoundary = offset === 0 || buffer[0] === 10;
  let text = buffer.subarray(boundaryBytes).toString('utf8');
  if (offset === 0 && text.startsWith('\uFEFF')) text = text.slice(1);
  // Neither a partial leading JSON record nor a trailing unterminated record
  // is needed for the catalog. Large native tool outputs are never returned.
  if (!startsAtBoundary) {
    const newline = text.indexOf('\n');
    if (newline < 0) return [];
    text = text.slice(newline + 1);
  }
  const lines = text.split('\n');
  return offset + size === totalSize ? lines : lines.slice(0, -1);
}

async function inspectSidecar(projectIdentity, sessionId) {
  await verifyDirectory(projectIdentity);
  const folder = path.join(projectIdentity.directory, sessionId);
  let folderStat;
  try {
    folderStat = await fs.lstat(folder, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false };
    return { invalid: true };
  }
  if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) return { invalid: true };
  let folderRealPath;
  try {
    folderRealPath = await fs.realpath(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false };
    return { invalid: true };
  }
  if (!contained(projectIdentity.realPath, folderRealPath)) return { invalid: true };
  const file = path.join(folder, 'custom-title.json');
  let fileStat;
  try {
    fileStat = await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false };
    return { invalid: true };
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > 8192n) return { invalid: true };
  let fileRealPath;
  try {
    fileRealPath = await fs.realpath(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false };
    return { invalid: true };
  }
  if (!contained(folderRealPath, fileRealPath)) return { invalid: true };
  try {
    const folderAfter = await fs.lstat(folder, { bigint: true });
    if (!folderAfter.isDirectory() || folderAfter.isSymbolicLink() ||
        folderAfter.dev !== folderStat.dev || folderAfter.ino !== folderStat.ino ||
        await fs.realpath(folder) !== folderRealPath) return { invalid: true };
  } catch {
    return { invalid: true };
  }
  await verifyDirectory(projectIdentity);
  return {
    present: true,
    folderDev: folderStat.dev,
    folderIno: folderStat.ino,
    folderRealPath,
    fileRealPath,
    dev: fileStat.dev,
    ino: fileStat.ino,
    size: fileStat.size,
    mtimeNs: fileStat.mtimeNs,
    ctimeNs: fileStat.ctimeNs,
  };
}

function sameSidecarState(cached, current) {
  if (current.invalid) return false;
  if (!cached && !current.present) return true;
  if (!cached || !current.present) return false;
  return cached.folderDev === current.folderDev &&
    cached.folderIno === current.folderIno &&
    cached.folderRealPath === current.folderRealPath &&
    cached.fileRealPath === current.fileRealPath &&
    sameStatTuple(cached, current);
}

async function sidecarTitle(projectIdentity, sessionId, budget) {
  await verifyDirectory(projectIdentity);
  const folder = path.join(projectIdentity.directory, sessionId);
  const folderIdentity = await directoryIdentity(folder, projectIdentity);
  const file = path.join(folder, 'custom-title.json');
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > 8192n || Number(before.size) > budget.remaining) {
    throw new Error('Invalid title metadata');
  }
  const fileRealBefore = await verifyFileLocation(file, folderIdentity);
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error('Title changed');
    const openedSize = Number(opened.size);
    budget.remaining -= openedSize;
    const buffer = Buffer.alloc(openedSize + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await fs.lstat(file, { bigint: true });
    const fileRealAfter = await verifyFileLocation(file, folderIdentity);
    if (BigInt(bytesRead) !== opened.size || after.isSymbolicLink() || !after.isFile() ||
        fileRealAfter !== fileRealBefore ||
        after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size) throw new Error('Title changed');
    const raw = buffer.subarray(0, bytesRead).toString('utf8');
    const value = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw);
    const clean = sameStatTuple(after, opened);
    return {
      title: object(value) ? safeText(value.customTitle) : '',
      clean,
      sidecar: clean ? {
        folderDev: folderIdentity.dev,
        folderIno: folderIdentity.ino,
        folderRealPath: folderIdentity.realPath,
        fileRealPath: fileRealAfter,
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeNs: after.mtimeNs,
        ctimeNs: after.ctimeNs,
      } : null,
    };
  } finally { await handle.close(); }
}

async function historyMetadata(projectIdentity, filename, budget, signal, warnings) {
  checkCancellation(signal);
  await verifyDirectory(projectIdentity);
  const sessionId = filename.slice(0, -6);
  const file = path.join(projectIdentity.directory, filename);
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Invalid history file');
  const fileRealPath = await verifyFileLocation(file, projectIdentity);

  const cached = metadataCache.get(fileRealPath);
  if (cached && cached.sessionId === sessionId && sameStatTuple(cached, before)) {
    const currentSidecar = await inspectSidecar(projectIdentity, sessionId);
    if (sameSidecarState(cached.sidecar, currentSidecar)) {
      const afterCache = await fs.lstat(file, { bigint: true });
      const afterCacheRealPath = await verifyFileLocation(file, projectIdentity);
      if (afterCache.isFile() && !afterCache.isSymbolicLink() &&
          afterCacheRealPath === fileRealPath && sameStatTuple(cached, afterCache)) {
        return { ...cached.entry };
      }
    }
    metadataCache.delete(fileRealPath);
  }

  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      metadataCache.delete(fileRealPath);
      throw new Error('History changed');
    }
    if (opened.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      metadataCache.delete(fileRealPath);
      throw new Error('History file exceeds supported size');
    }
    const totalSize = Number(opened.size);
    // Adjacent head/tail windows are one contiguous read, including any split UTF-8 title.
    const contiguous = totalSize <= 2 * WINDOW_BYTES;
    const lines = await readMetadataWindow(handle, contiguous ? totalSize : WINDOW_BYTES, 0, budget, totalSize);
    if (!contiguous) {
      for (const line of await readMetadataWindow(handle, WINDOW_BYTES, totalSize - WINDOW_BYTES, budget, totalSize)) lines.push(line);
    }
    let title = '', generatedTitle = '';
    let cwd = '';
    let lastActivity = validEpochMs(Number(opened.mtimeMs));
    for (const line of lines) {
      checkCancellation(signal);
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!object(record) || (record.sessionId !== undefined && record.sessionId !== sessionId)) continue;
      // Deliberately omit summaries, firstPrompt, lastPrompt, message.content,
      // assistant outputs, attachments, and tool results.
      if (record.type === 'ai-title') generatedTitle = safeText(record.aiTitle) || generatedTitle;
      if (record.type === 'custom-title') title = safeText(record.customTitle) || title;
      if (!cwd) cwd = safeText(record.cwd, 32768);
      const timestamp = typeof record.timestamp === 'number' ? record.timestamp
        : typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
      const validTimestamp = validEpochMs(timestamp);
      if (validTimestamp !== null) {
        lastActivity = lastActivity === null ? validTimestamp : Math.max(lastActivity, validTimestamp);
      }
    }
    let sidecarState = null;
    let sidecarClean = true;
    try {
      const sidecarResult = await sidecarTitle(projectIdentity, sessionId, budget);
      if (sidecarResult.title) title = sidecarResult.title;
      sidecarState = sidecarResult.sidecar;
      sidecarClean = sidecarResult.clean;
    } catch (error) {
      if (error.code === 'DIRECTORY_CHANGED' || error.code === 'DIRECTORY_UNAVAILABLE') await verifyDirectory(projectIdentity);
      if (error.code !== 'ENOENT') {
        sidecarClean = false;
        warnings.add('Some Claude custom title metadata was unreadable or unsafe; a fallback title is shown.');
      }
    }
    await verifyDirectory(projectIdentity);
    const after = await fs.lstat(file, { bigint: true });
    const afterRealPath = await verifyFileLocation(file, projectIdentity);
    if (!after.isFile() || after.isSymbolicLink() || afterRealPath !== fileRealPath ||
        after.dev !== opened.dev || after.ino !== opened.ino) {
      metadataCache.delete(fileRealPath);
      throw new Error('History changed');
    }
    const entry = Object.freeze({
      session_id: sessionId,
      title: title || generatedTitle,
      cwd,
      live: false,
      last_activity_at: lastActivity,
      last_contact_at: null,
    });
    if (sidecarClean && sameStatTuple(after, opened)) {
      cacheSet(fileRealPath, {
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeNs: after.mtimeNs,
        ctimeNs: after.ctimeNs,
        sessionId,
        sidecar: sidecarState,
        entry,
      });
    } else {
      metadataCache.delete(fileRealPath);
    }
    return { ...entry };
  } finally { await handle.close(); }
}

const hash = value => createHash('sha256').update(value).digest('hex');
const byKey = (left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
const nextToken = (scope, position) => Buffer.from(JSON.stringify({ v: 1, scope, ...position })).toString('base64url');
function readCatalogCursor(cursor, scope) {
  if (cursor == null) return null;
  if (typeof cursor === 'string' && cursor.length <= 512 && /^[A-Za-z0-9_-]+$/.test(cursor)) {
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (value?.v === 1 && value.scope === scope && typeof value.project === 'string' && /^[0-9a-f]{64}$/.test(value.project) &&
          typeof value.file === 'string' && (value.file === '' || UUID_FILE.test(value.file))) return value;
    } catch { /* invalid opaque cursor */ }
  }
  throw failure('Invalid Claude catalog cursor.', 'invalid_argument');
}

// Keep a bounded window of names, independent of filesystem enumeration order.
// The extra name identifies the first unprocessed entry, even across empty catalog pages.
async function nameWindow(directory, limit, keyOf, from, signal) {
  const names = [];
  const handle = await fs.opendir(directory);
  for await (const entry of handle) {
    checkCancellation(signal);
    const key = keyOf(entry);
    if (key === null || key < from) continue;
    names.push({ name: entry.name, key });
    if (names.length === 2 * limit) {
      names.sort(byKey);
      names.length = limit;
    }
  }
  return names.sort(byKey).slice(0, limit);
}

async function scanNative(root, before, signal, warnings) {
  const nativeProjects = [];
  let rootIdentity;
  let next;
  const budget = { remaining: MAX_SCAN_BYTES };
  let totalFiles = 0;
  // Keep the remaining call time for live peer verification and the other
  // providers. The cursor resumes at the first unprocessed project or file.
  const stopAt = performance.now() + Math.min(remainingMs(signal), CALL_DEADLINE_MS) / 3;
  try {
    rootIdentity = await directoryIdentity(root);
    const projects = await nameWindow(root, MAX_PROJECTS + 1,
      entry => entry.isDirectory() && !entry.isSymbolicLink() ? hash(entry.name) : null, before?.project ?? '', signal);
    await verifyDirectory(rootIdentity);
    let window;
    for (const [index, project] of projects.entries()) {
      checkCancellation(signal);
      if (index === MAX_PROJECTS || (index > 0 && performance.now() >= stopAt)) {
        next = { project: project.key, file: '' };
        break;
      }
      // Overlap only independent directory lookups. File reads, cursor order
      // and the shared byte budget stay sequential.
      if (index % PROJECT_WINDOW === 0) {
        window = await Promise.allSettled(projects.slice(index, index + PROJECT_WINDOW).map(async entry => {
          const directory = path.join(root, entry.name);
          const identity = await directoryIdentity(directory, rootIdentity);
          checkCancellation(signal);
          const files = await nameWindow(directory, MAX_HISTORY_FILES - totalFiles + 1,
            item => UUID_FILE.test(item.name) ? item.name : null, entry.key === before?.project ? before.file : '', signal);
          return { identity, files };
        }));
      }
      const result = window[index % PROJECT_WINDOW];
      try {
        if (result.status === 'rejected') throw result.reason;
        const { identity: projectIdentity, files } = result.value;
        if (!files.length) continue;
        const values = [];
        await verifyDirectory(projectIdentity);
        for (const file of files) {
          if (totalFiles >= MAX_HISTORY_FILES || budget.remaining < WINDOW_BYTES * 2 + 8193 ||
              (totalFiles > 0 && performance.now() >= stopAt)) {
            next = { project: project.key, file: file.name };
            break;
          }
          totalFiles++;
          try { values.push(await historyMetadata(projectIdentity, file.name, budget, signal, warnings)); }
          catch (error) {
            checkCancellation(signal);
            if (error.code === 'DIRECTORY_CHANGED' || error.code === 'DIRECTORY_UNAVAILABLE') throw error;
            warnings.add('Some Claude conversation metadata was unreadable or unsafe and was skipped. Check read access, then retry.');
          }
        }
        await verifyDirectory(projectIdentity);
        nativeProjects.push({ key: project.key, identity: projectIdentity, values });
      } catch (error) {
        checkCancellation(signal);
        await verifyDirectory(rootIdentity);
        checkCancellation(signal);
        if (next?.project === project.key) {
          next = { project: project.key, file: project.key === before?.project ? before.file : '' };
        }
        warnings.add(directoryWarning(
          error.code === 'ENOENT' || error.code === 'ENOTDIR' ? metadataError('DIRECTORY_CHANGED') : error,
          'project',
        ));
      }
      if (next) break;
    }
  } catch (error) {
    checkCancellation(signal);
    if (error.code !== 'ENOENT' || rootIdentity || before) {
      const rootError = error.code === 'ENOENT' || (error.code === 'ENOTDIR' && (rootIdentity || before))
        ? metadataError('DIRECTORY_CHANGED')
        : error;
      warnings.add(directoryWarning(rootError, 'root'));
    }
    rootIdentity = undefined;
    nativeProjects.length = 0;
    next = undefined;
  }
  return { rootIdentity, nativeProjects, next };
}

/** Metadata-only catalog. A cursor advances the bounded native discovery, not
 * the live sessions or bridge contacts, which are always current observations.
 */
export async function listClaudeConversations({ registryDir, projectsDir = path.join(os.homedir(), '.claude', 'projects'),
  stateDir, ownerThreadId, cursor, signal, probe, exchange } = {}) {
  validateHistoryOwner(ownerThreadId);
  checkCancellation(signal);
  const warnings = new Set();
  const conversations = new Map();
  const root = path.resolve(projectsDir);
  // Keep cursors issued to the panel before removal of the unused search argument.
  const scope = hash(JSON.stringify([root, ownerThreadId, '']));
  const before = readCatalogCursor(cursor, scope);
  let { rootIdentity, nativeProjects, next } = await scanNative(root, before, signal, warnings);
  checkCancellation(signal);
  const liveSessions = [];
  try {
    const checked = await verifiedClaudeSessions({ registryDir, signal, probe });
    if (checked.issues.some(issue => ['target_unverified', 'target_busy', 'state_unavailable', 'identity_check_unavailable', 'access_denied'].includes(issue.reason))) {
      warnings.add('Some Claude inboxes could not be verified.');
    }
    for (const live of checked.sessions) {
      try { validateClaudeHistoryId(live.sessionId); } catch { warnings.add('Some live Claude session identifiers are unsupported.'); continue; }
      liveSessions.push(live);
    }
  } catch (error) {
    checkCancellation(signal);
    if (error?.code === 'BRIDGE_DEADLINE' || error?.code === 'BRIDGE_OUTPUT_BUSY') throw error;
    warnings.add('The live Claude session registry could not be read.');
  }
  const resolvedExchange = exchange === undefined ? await listBridgeContacts({ stateDir, ownerThreadId, signal }) : exchange;
  for (const warning of resolvedExchange.warnings ?? []) warnings.add(warning);
  // Keep native metadata private until final ancestor checks pass. A root or
  // project replacement cannot authorize following a new junction and cannot
  // turn earlier snapshots into catalog results for a different directory.
  let rootUnchanged = true;
  if (rootIdentity) {
    try { await verifyDirectory(rootIdentity); }
    catch (error) { rootUnchanged = false; warnings.add(directoryWarning(error, 'root')); }
  }
  if (rootUnchanged) for (const project of nativeProjects) {
    checkCancellation(signal);
    try {
      await verifyDirectory(project.identity);
      for (const value of project.values) {
        const existing = conversations.get(value.session_id);
        if (!existing || (value.last_activity_at ?? 0) > (existing.last_activity_at ?? 0)) conversations.set(value.session_id, value);
      }
    } catch (error) {
      checkCancellation(signal);
      if (rootIdentity) {
        try { await verifyDirectory(rootIdentity); }
        catch (rootError) {
          checkCancellation(signal);
          conversations.clear();
          rootUnchanged = false;
          warnings.add(directoryWarning(rootError, 'root'));
          break;
        }
      }
      checkCancellation(signal);
      if (next && project.key <= next.project) {
        next = { project: project.key, file: project.key === before?.project ? before.file : '' };
      }
      warnings.add(directoryWarning(error, 'project'));
    }
  }
  if (rootIdentity && rootUnchanged) {
    try { await verifyDirectory(rootIdentity); }
    catch (error) {
      conversations.clear();
      rootUnchanged = false;
      warnings.add(directoryWarning(error, 'root'));
    }
  }
  checkCancellation(signal);
  for (const live of liveSessions) {
    const prior = conversations.get(live.sessionId);
    conversations.set(live.sessionId, { session_id: live.sessionId,
      title: safeText(live.name) || prior?.title || '', cwd: safeText(live.cwd, 32768) || prior?.cwd || '', live: true,
      entrypoint: live.entrypoint,
      last_activity_at: prior?.last_activity_at ?? null, last_contact_at: null });
  }
  for (const [sessionId, lastContact] of resolvedExchange.contacts) {
    const prior = conversations.get(sessionId) ?? { session_id: sessionId, title: '', cwd: '', live: false,
      last_activity_at: null, last_contact_at: null };
    prior.last_contact_at = lastContact;
    conversations.set(sessionId, prior);
  }
  const result = [...conversations.values()]
    .sort((left, right) => (resolvedExchange.orders.get(right.session_id) ?? 0) - (resolvedExchange.orders.get(left.session_id) ?? 0) ||
      (right.last_activity_at ?? 0) - (left.last_activity_at ?? 0) || left.session_id.localeCompare(right.session_id));
  const nextCursor = rootUnchanged && next ? nextToken(scope, next) : null;
  if (nextCursor) warnings.add('The catalog scan is incomplete. Continue discovery to search more archived Claude conversations.');
  return { conversations: result, warnings: [...warnings], next_cursor: nextCursor };
}
