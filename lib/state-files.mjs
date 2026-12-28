import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const isWindowsSharingError = error => process.platform === 'win32' &&
  ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);

const sleep = new Int32Array(new SharedArrayBuffer(4));

export function waitForSharingRetry(error, until, now = () => performance.now()) {
  const remaining = until - now();
  if (!isWindowsSharingError(error) || remaining <= 0) return false;
  Atomics.wait(sleep, 0, 0, Math.min(25, remaining));
  return true;
}

/** Best-effort parent directory fsync after an atomic rename on POSIX. */
export function syncParentDirSync(file) {
  if (process.platform === 'win32') return;
  let fd;
  try {
    fd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
    fs.fsyncSync(fd);
  } catch {
    // Best-effort durability only: never turn a committed rename into a false failure.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Replace a prepared document without repeating the caller's mutation or releasing its lock. */
export function replaceTextSync(file, text, { now = () => performance.now() } = {}) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
    const until = now() + 1000;
    for (;;) {
      try { fs.renameSync(tmp, file); break; }
      catch (error) { if (!waitForSharingRetry(error, until, now)) throw error; }
    }
    syncParentDirSync(file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

const statOptions = { bigint: true };
const regular = stat => stat.isFile() && !stat.isSymbolicLink();
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// JSON.parse keeps the last duplicate, which can hide a prior delivery or its
// status. Scan the validated syntax for object keys, decoding only escaped names.
export function parseSnapshotJson(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object') return value;
  const objects = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') objects.push(new Set());
    else if (text[i] === '}') objects.pop();
    else if (text[i] === '"') {
      const start = ++i;
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      const end = i;
      while (text.charCodeAt(i + 1) <= 32) i++;
      if (text[i + 1] !== ':') continue;
      let key = text.slice(start, end);
      if (key.includes('\\')) key = JSON.parse(text.slice(start - 1, end + 1));
      const keys = objects.at(-1);
      if (keys.has(key)) throw new SyntaxError('Duplicate JSON member in bridge state.');
      keys.add(key);
    }
  }
  return value;
}

/** One small registry read. Callers own format validation, public errors and retries. */
export function readBoundedJson(file, maxBytes, { invalid, found, validate }) {
  const limit = BigInt(maxBytes);
  const before = fs.lstatSync(file, statOptions);
  found?.();
  if (!regular(before) || before.size > limit) throw invalid('entry');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EISDIR') throw invalid('entry');
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, statOptions);
    if (!opened.isFile() || !sameFile(opened, before) || opened.size > limit) throw invalid('open');
    const expectedSize = Number(opened.size);
    const data = Buffer.allocUnsafe(Math.min(maxBytes, expectedSize) + 1);
    let bytesRead = 0;
    while (bytesRead < data.length) {
      const n = fs.readSync(fd, data, bytesRead, data.length - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    if (bytesRead > maxBytes) throw invalid('size');
    const after = fs.lstatSync(file, statOptions);
    if (bytesRead !== expectedSize || !regular(after) || !sameFile(after, opened)) throw invalid('read');
    let value;
    const bytes = data.subarray(0, bytesRead);
    if (!isUtf8(bytes)) throw invalid('json');
    const text = bytes.toString('utf8');
    try { value = parseSnapshotJson(text); }
    catch (error) { throw invalid('json', error); }
    return validate(value);
  } finally { fs.closeSync(fd); }
}
