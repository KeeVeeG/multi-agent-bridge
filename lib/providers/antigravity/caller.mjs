// Per-call metadata, lock-free atomic hook correlation store, and caller resolution for Antigravity.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { ensureStateDirectory } from '../../state-directory.mjs';
import { isWindowsSharingError, readBoundedJson, waitForSharingRetry } from '../../state-files.mjs';
import { defaultStateDir, ownerId } from '../../store.mjs';
import { getAntigravityConversation, getAntigravityHosts } from './host.mjs';

export const CALLERS_DIR = 'antigravity-callers';
export const CALLER_TTL_MS = 60_000;
export const TOOL_ARGS_TTL_MS = 30_000;

const MAX_EVENT_BYTES = 8_192;
const MAX_PTU_PER_CONVERSATION = 16;
const MAX_PTU_TOTAL = 64;
const MAX_DENIED_TOTAL = 64;
const MAX_SES_TOTAL = 128;
const STALE_TEMP_MS = 5_000;
const MAX_CONVERSATION_ID_BYTES = 500; // Leaves room for `'antigravity:'` prefix within ownerId's 512-byte cap.
const PTU_FILE_RE = /^ptu-(\d{13,})-([0-9a-f]{8,24})\.json$/;
const DENIED_FILE_RE = /^denied-(\d{13,})-[0-9a-f]{12}\.json$/;
const SES_FILE_RE = /^ses-([0-9a-f]{16})\.json$/;
const TEMP_FILE_RE = /^\.(?:tmp|used)-/;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

export const BRIDGE_SERVER_NAMES = new Set([
  'multi-agent-bridge',
  'plugin_multi-agent-bridge',
  'multi-agent-bridge_multi-agent-bridge',
  'plugin_multi-agent-bridge_multi-agent-bridge',
]);

export const BRIDGE_TOOL_NAMES = new Set([
  'send',
  'list_deliveries',
  'list_conversations',
  'bridge_doctor',
]);

const ALLOWED_TOOL_PREFIXES = [
  ...[...BRIDGE_SERVER_NAMES].flatMap(server => [`mcp__${server}__`, `${server}__`]),
  'multi-agent-bridge:',
  'multi-agent-bridge_',
].sort((left, right) => right.length - left.length);

const SESSION_FALLBACK_DISALLOWED_TOOLS = new Set(['send', 'list_deliveries']);

function retryChanged(until) {
  const remaining = until - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuffer, 0, 0, Math.min(10, remaining));
  return true;
}

const META_KEYS = [
  'x-antigravity-turn-metadata',
  'antigravity.google/conversation_id',
  'com.google.antigravity/conversationId',
  'antigravity/conversationId',
  'antigravity/conversation_id',
  'conversationId',
  'conversation_id',
];

export const SUBAGENT_PARENT_KEYS = Object.freeze([
  'antigravity.google/parent_conversation_id',
  'antigravity.google/parentConversationId',
  'com.google.antigravity/parent_conversation_id',
  'com.google.antigravity/parentConversationId',
  'antigravity/parent_conversation_id',
  'antigravity/parentConversationId',
  'parent_conversation_id',
  'parentConversationId',
]);

export const SUBAGENT_ROOT_KEYS = Object.freeze([
  'antigravity.google/root_conversation_id',
  'antigravity.google/rootConversationId',
  'com.google.antigravity/root_conversation_id',
  'com.google.antigravity/rootConversationId',
  'antigravity/root_conversation_id',
  'antigravity/rootConversationId',
  'root_conversation_id',
  'rootConversationId',
]);

function callerInvalid(message) {
  return failure(message, 'caller_invalid', { application: 'antigravity' });
}

function subagentDenied() {
  return failure(
    'Only main Antigravity conversations may use bridge tools; subagent calls are refused.',
    'access_denied',
    { application: 'antigravity', subagent: true },
  );
}

function ambiguousSubagentToolArgs() {
  return failure(
    'Multiple concurrent Antigravity tool calls matched the same arguments, including a blocked subagent call; caller identity could not be verified.',
    'caller_unverified',
    { application: 'antigravity' },
  );
}

function isPresentSubagentValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function parseTurnMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  if (!Object.hasOwn(metadata, 'x-antigravity-turn-metadata')) return undefined;
  let turn = metadata['x-antigravity-turn-metadata'];
  if (turn === undefined) return undefined;
  if (typeof turn === 'string') {
    try {
      turn = JSON.parse(turn);
    } catch {
      throw callerInvalid('Invalid Antigravity turn metadata.');
    }
  }
  if (turn === null || typeof turn !== 'object' || Array.isArray(turn)) {
    throw callerInvalid('Invalid Antigravity turn metadata.');
  }
  return turn;
}

function collectSubagentFields(metadata, turn) {
  const parentValues = [];
  const rootValues = [];
  for (const source of turn ? [metadata, turn] : [metadata]) {
    for (const key of SUBAGENT_PARENT_KEYS) {
      if (Object.hasOwn(source, key)) parentValues.push(source[key]);
    }
    for (const key of SUBAGENT_ROOT_KEYS) {
      if (Object.hasOwn(source, key)) rootValues.push(source[key]);
    }
  }
  return { parentValues, rootValues };
}

export function hasAntigravitySubagentMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  let turn;
  try {
    turn = parseTurnMetadata(metadata);
  } catch {
    return true;
  }
  const { parentValues, rootValues } = collectSubagentFields(metadata, turn);
  return parentValues.some(isPresentSubagentValue) || rootValues.some(isPresentSubagentValue);
}

export function assertNotAntigravitySubagent(metadata, resolvedConversationId) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return;
  const normalizedRoots = new Set();
  const checkFields = (parentValues, rootValues) => {
    for (const parentId of parentValues) {
      if (!isPresentSubagentValue(parentId)) continue;
      throw subagentDenied();
    }
    for (const rootId of rootValues) {
      if (!isPresentSubagentValue(rootId)) continue;
      if (typeof rootId !== 'string' || !rootId.trim() || /[\r\n\0]/.test(rootId)) {
        throw subagentDenied();
      }
      const trimmedRoot = rootId.trim();
      normalizedRoots.add(trimmedRoot);
      if (
        typeof resolvedConversationId === 'string' &&
        resolvedConversationId.length > 0 &&
        trimmedRoot !== resolvedConversationId
      ) {
        throw subagentDenied();
      }
    }
    if (normalizedRoots.size > 1) {
      throw subagentDenied();
    }
  };

  // Check top-level subagent markers BEFORE parsing x-antigravity-turn-metadata so
  // malformed turn metadata alongside top-level subagent keys always fails with access_denied.
  const top = collectSubagentFields(metadata, undefined);
  checkFields(top.parentValues, top.rootValues);

  let turn;
  try {
    turn = parseTurnMetadata(metadata);
  } catch (error) {
    if (normalizedRoots.size > 0) throw subagentDenied();
    throw error;
  }
  if (turn) {
    const nested = collectSubagentFields({}, turn);
    checkFields(nested.parentValues, nested.rootValues);
  }
}

export function normalizeBridgeToolName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (BRIDGE_TOOL_NAMES.has(trimmed)) return trimmed;
  for (const prefix of ALLOWED_TOOL_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      const bare = trimmed.slice(prefix.length);
      if (BRIDGE_TOOL_NAMES.has(bare)) return bare;
    }
  }
  return null;
}

function matchesToolName(recordedName, requestedName) {
  const normRecorded = normalizeBridgeToolName(recordedName);
  const normRequested = normalizeBridgeToolName(requestedName);
  return Boolean(normRecorded && normRequested && normRecorded === normRequested);
}

function validateConversationOwner(value, errorMessage = 'Invalid Antigravity conversation identity.') {
  if (typeof value !== 'string') {
    throw callerInvalid(errorMessage);
  }
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(value) || trimmed.startsWith('-') || Buffer.byteLength(trimmed, 'utf8') > MAX_CONVERSATION_ID_BYTES) {
    throw callerInvalid(errorMessage);
  }
  try {
    return ownerId(trimmed);
  } catch {
    throw callerInvalid(errorMessage);
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function hashAntigravityArgs(args) {
  return crypto.createHash('sha256').update(canonicalJson(args ?? {})).digest('hex');
}

function extractMetaCandidates(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return { present: false, candidates: [] };
  const present = META_KEYS.some(key => Object.hasOwn(metadata, key));
  if (!present) return { present: false, candidates: [] };

  const turn = parseTurnMetadata(metadata);

  const rawCandidates = [
    turn?.conversation_id,
    turn?.conversationId,
    metadata['antigravity.google/conversation_id'],
    metadata['com.google.antigravity/conversationId'],
    metadata['antigravity/conversationId'],
    metadata['antigravity/conversation_id'],
    metadata.conversationId,
    metadata.conversation_id,
  ].filter(value => value !== undefined);

  if (rawCandidates.some(value => typeof value !== 'string' || !value.trim())) {
    throw callerInvalid('Invalid Antigravity conversation identity in MCP metadata.');
  }

  const normalized = rawCandidates.map(value =>
    validateConversationOwner(value, 'Invalid Antigravity conversation identity in MCP metadata.'),
  );
  const identities = [...new Set(normalized)];
  if (identities.length > 1) {
    throw callerInvalid('Conflicting Antigravity conversation identities in MCP metadata.');
  }
  return { present: true, candidates: identities };
}

export function antigravityConversationId(metadata = {}) {
  assertNotAntigravitySubagent(metadata);
  const { candidates } = extractMetaCandidates(metadata);
  const conversationId = candidates[0];
  if (!conversationId) {
    if (hasAntigravitySubagentMetadata(metadata)) {
      throw subagentDenied();
    }
    throw callerInvalid('The calling Antigravity conversation identity is unavailable in this tool call.');
  }
  assertNotAntigravitySubagent(metadata, conversationId);
  return conversationId;
}

export function hasAntigravityCallerMetadata(metadata) {
  const { present } = extractMetaCandidates(metadata);
  return present || hasAntigravitySubagentMetadata(metadata);
}

export function callersDirPaths(stateDir) {
  const root = path.resolve(stateDir || defaultStateDir());
  return { root, dir: path.join(root, CALLERS_DIR) };
}

function checkDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform !== 'win32' && typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw failure('Antigravity caller store must use a private real local state directory.', 'state_unavailable');
  }
}

function ensureCallersDir(stateDir) {
  const { root, dir } = callersDirPaths(stateDir);
  ensureStateDirectory(root);
  checkDirectory(root);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  checkDirectory(dir);
  return { root, dir };
}

function validateEventRecord(value, kind) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1) {
    throw failure('Invalid Antigravity caller event format.', 'state_unavailable');
  }
  if (!Number.isSafeInteger(value.recordedAt) || value.recordedAt <= 0) {
    throw failure('Invalid Antigravity caller event timestamp.', 'state_unavailable');
  }
  if (kind === 'denied') {
    const toolCallId = normalizeToolCallId(value.toolCallId) || undefined;
    if (value.toolCallId !== undefined && !toolCallId) {
      throw failure('Invalid denied Antigravity call ID.', 'state_unavailable');
    }
    let toolName;
    if (value.toolName !== undefined) {
      toolName = normalizeBridgeToolName(value.toolName);
      if (!toolName) {
        throw failure('Invalid denied Antigravity tool name.', 'state_unavailable');
      }
    }
    let argsHash;
    if (value.argsHash !== undefined) {
      if (typeof value.argsHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.argsHash)) {
        throw failure('Invalid denied Antigravity arguments hash.', 'state_unavailable');
      }
      argsHash = value.argsHash;
    }
    if (!toolCallId && !(toolName && argsHash)) {
      throw failure('Invalid denied Antigravity call record.', 'state_unavailable');
    }
    const deniedEvent = typeof value.event === 'string' && value.event.trim() ? value.event.trim() : undefined;
    return {
      schemaVersion: 1,
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(argsHash ? { argsHash } : {}),
      ...(deniedEvent ? { event: deniedEvent } : {}),
      recordedAt: value.recordedAt,
    };
  }
  const validId = validateConversationOwner(value.conversationId);
  const rawEvent = typeof value.event === 'string' && value.event.trim() ? value.event.trim() : (kind === 'ptu' ? 'PreToolUse' : 'PreInvocation');
  const toolName = typeof value.toolName === 'string' && value.toolName.trim() ? value.toolName.trim() : undefined;
  if (kind === 'ptu' && (!toolName || !normalizeBridgeToolName(toolName))) {
    throw failure('Invalid Antigravity PreToolUse tool name in caller store.', 'state_unavailable');
  }
  const normalizedRecordToolCallId = normalizeToolCallId(value.toolCallId);
  return {
    schemaVersion: 1,
    conversationId: validId,
    ...(normalizedRecordToolCallId ? { toolCallId: normalizedRecordToolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(typeof value.argsHash === 'string' && /^[a-f0-9]{64}$/.test(value.argsHash) ? { argsHash: value.argsHash } : {}),
    ...(typeof value.cwd === 'string' && value.cwd ? { cwd: value.cwd } : {}),
    event: rawEvent,
    recordedAt: value.recordedAt,
  };
}

function readEventFile(filePath, kind, signal) {
  const until = performance.now() + 500;
  const checks = {
    validate: value => validateEventRecord(value, kind),
    invalid(phase) {
      if (phase === 'open' || phase === 'read') {
        const changedError = new Error('Antigravity caller event changed while reading.');
        changedError.code = 'CALLER_FILE_CHANGED';
        return changedError;
      }
      return failure('Antigravity caller correlation store entry is malformed or unreadable.', 'state_unavailable');
    },
  };
  let attempts = 0;
  for (;;) {
    throwIfStopped(signal);
    attempts++;
    try {
      return readBoundedJson(filePath, MAX_EVENT_BYTES, checks);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      const changed = error.code === 'CALLER_FILE_CHANGED';
      const sharing = isWindowsSharingError(error);
      if (changed) {
        const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 10) : until;
        if (retryChanged(retryUntil)) continue;
      } else if (sharing) {
        const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
        if (waitForSharingRetry(error, retryUntil)) continue;
      }
      if (sharing || (changed && kind === 'denied')) {
        throw failure('Antigravity caller correlation store is temporarily busy; retry.', 'state_busy', {
          ...(typeof error.code === 'string' ? { code: error.code } : {}),
        });
      }
      if (changed) return null;
      throw error;
    }
  }
}

function readCallerEntries(stateDir, signal, mode = 'all') {
  throwIfStopped(signal);
  const { root, dir } = callersDirPaths(stateDir);
  try {
    checkDirectory(root);
    checkDirectory(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw failure('Antigravity caller correlation store could not be listed.', 'state_unavailable');
  }
  const entries = [];
  for (const name of names) {
    throwIfStopped(signal);
    if (TEMP_FILE_RE.test(name)) continue;
    let kind = null;
    if (mode === 'denied') {
      if (!DENIED_FILE_RE.test(name)) continue;
      kind = 'denied';
    } else if (PTU_FILE_RE.test(name)) kind = 'ptu';
    else if (mode !== 'ptu' && SES_FILE_RE.test(name)) kind = 'ses';
    else continue;
    const filePath = path.join(dir, name);
    const parsed = readEventFile(filePath, kind, signal);
    if (parsed) {
      entries.push({ ...parsed, kind, filePath, filename: name });
    }
  }
  return entries;
}

function isFresh(entry, now, ttlMs = CALLER_TTL_MS) {
  const age = now - entry.recordedAt;
  return age >= -60_000 && age <= ttlMs;
}

export function hasFreshAntigravityCaller({ stateDir, now = Date.now(), signal } = {}) {
  throwIfStopped(signal);
  const { dir } = callersDirPaths(stateDir);
  try {
    checkDirectory(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return true;
  }
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return true;
  }
  for (const name of names) {
    throwIfStopped(signal);
    if (TEMP_FILE_RE.test(name)) continue;
    let kind = null;
    if (/^ptu-.+\.json$/.test(name)) kind = 'ptu';
    else if (/^ses-.+\.json$/.test(name)) kind = 'ses';
    else continue;
    const filePath = path.join(dir, name);
    let parsed;
    try {
      parsed = readEventFile(filePath, kind, signal);
    } catch (error) {
      throwIfStopped(signal);
      if (error.code === 'ENOENT') continue;
      return true;
    }
    if (!parsed) continue;
    if (isFresh(parsed, now, CALLER_TTL_MS)) return true;
  }
  return false;
}

function writeEventFileAtomic(dir, targetName, payloadText) {
  const targetPath = path.join(dir, targetName);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, payloadText, { flag: 'wx', mode: 0o600 });
    const until = performance.now() + 1000;
    let attempts = 0;
    for (;;) {
      attempts++;
      try {
        fs.renameSync(tmpPath, targetPath);
        renamed = true;
        return targetPath;
      } catch (error) {
        const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
        if (!waitForSharingRetry(error, retryUntil)) throw error;
      }
    }
  } finally {
    if (!renamed) safeUnlink(tmpPath);
  }
}

function safeUnlink(filePath) {
  try { fs.unlinkSync(filePath); } catch { /* ignore ENOENT / concurrent deletion */ }
}

const isStaleMtime = (mtimeMs, now, ttlMs) => (now - mtimeMs > ttlMs) || (mtimeMs - now > CALLER_TTL_MS);

function pruneCallersDir(dir, now) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const ptuFiles = [];
  const deniedFiles = [];
  const sesFiles = [];
  for (const name of names) {
    const filePath = path.join(dir, name);
    if (TEMP_FILE_RE.test(name)) {
      try {
        const stat = fs.lstatSync(filePath);
        if (stat.isFile() && isStaleMtime(stat.mtimeMs, now, STALE_TEMP_MS)) safeUnlink(filePath);
      } catch { /* ignore concurrent unlink */ }
      continue;
    }
    if (DENIED_FILE_RE.test(name)) {
      try {
        const parsed = readEventFile(filePath, 'denied');
        if (!parsed) continue;
        if (!isFresh(parsed, now, CALLER_TTL_MS)) {
          safeUnlink(filePath);
        } else {
          deniedFiles.push({ filePath, name, recordedAt: parsed.recordedAt });
        }
      } catch (error) {
        if (error?.reason === 'state_unavailable' || error?.reason === 'caller_invalid') {
          try {
            const stat = fs.lstatSync(filePath);
            if (stat.isFile() && !stat.isSymbolicLink() && isStaleMtime(stat.mtimeMs, now, CALLER_TTL_MS)) {
              safeUnlink(filePath);
            }
          } catch { /* ignore concurrent unlink */ }
        }
      }
      continue;
    }
    if (PTU_FILE_RE.test(name)) {
      try {
        const parsed = readEventFile(filePath, 'ptu');
        if (!parsed) continue;
        if (!isFresh(parsed, now, CALLER_TTL_MS)) {
          safeUnlink(filePath);
        } else {
          ptuFiles.push({ filePath, name, conversationId: parsed.conversationId, recordedAt: parsed.recordedAt });
        }
      } catch (error) {
        if (error?.reason === 'state_unavailable' || error?.reason === 'caller_invalid') {
          try {
            const stat = fs.lstatSync(filePath);
            if (stat.isFile() && !stat.isSymbolicLink() && isStaleMtime(stat.mtimeMs, now, CALLER_TTL_MS)) {
              safeUnlink(filePath);
            }
          } catch { /* ignore concurrent unlink */ }
        }
      }
      continue;
    }
    if (SES_FILE_RE.test(name)) {
      try {
        const parsed = readEventFile(filePath, 'ses');
        if (!parsed) continue;
        if (!isFresh(parsed, now, CALLER_TTL_MS)) {
          safeUnlink(filePath);
        } else {
          sesFiles.push({ filePath, name, conversationId: parsed.conversationId, recordedAt: parsed.recordedAt });
        }
      } catch (error) {
        if (error?.reason === 'state_unavailable' || error?.reason === 'caller_invalid') {
          try {
            const stat = fs.lstatSync(filePath);
            if (stat.isFile() && !stat.isSymbolicLink() && isStaleMtime(stat.mtimeMs, now, CALLER_TTL_MS)) {
              safeUnlink(filePath);
            }
          } catch { /* ignore concurrent unlink */ }
        }
      }
    }
  }

  // Enforce per-conversation cap (max 16 newest ptu-* per conversation) and global cap (max 64 total ptu-*).
  ptuFiles.sort((left, right) => right.recordedAt - left.recordedAt || right.name.localeCompare(left.name));
  const perConvCount = new Map();
  const kept = [];
  for (const item of ptuFiles) {
    const count = perConvCount.get(item.conversationId) ?? 0;
    if (count >= MAX_PTU_PER_CONVERSATION) {
      safeUnlink(item.filePath);
      continue;
    }
    perConvCount.set(item.conversationId, count + 1);
    kept.push(item);
  }
  if (kept.length > MAX_PTU_TOTAL) {
    // Keep at least the single newest ptu-* per distinct conversation before dropping older extras.
    const seenConv = new Set();
    const guaranteed = [];
    const overflow = [];
    for (const item of kept) {
      if (!seenConv.has(item.conversationId)) {
        seenConv.add(item.conversationId);
        guaranteed.push(item);
      } else {
        overflow.push(item);
      }
    }
    const finalKept = new Set([
      ...guaranteed.slice(0, MAX_PTU_TOTAL),
      ...overflow.slice(0, Math.max(0, MAX_PTU_TOTAL - guaranteed.length)),
    ]);
    for (const item of kept) {
      if (!finalKept.has(item)) safeUnlink(item.filePath);
    }
  }

  if (deniedFiles.length > MAX_DENIED_TOTAL) {
    deniedFiles.sort((left, right) => right.recordedAt - left.recordedAt || right.name.localeCompare(left.name));
    for (const item of deniedFiles.slice(MAX_DENIED_TOTAL)) {
      safeUnlink(item.filePath);
    }
  }

  if (sesFiles.length > MAX_SES_TOTAL) {
    sesFiles.sort((left, right) => right.recordedAt - left.recordedAt || right.name.localeCompare(left.name));
    for (const item of sesFiles.slice(MAX_SES_TOTAL)) {
      safeUnlink(item.filePath);
    }
  }
}

function claimPtuFile(filePath, signal) {
  if (!filePath) return true;
  const dir = path.dirname(filePath);
  const usedPath = path.join(dir, `.used-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const until = performance.now() + 250;
  let attempts = 0;
  for (;;) {
    throwIfStopped(signal);
    attempts++;
    try {
      fs.renameSync(filePath, usedPath);
      safeUnlink(usedPath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      if (isWindowsSharingError(error)) {
        const retryUntil = attempts <= 2 ? Math.max(until, performance.now() + 25) : until;
        if (waitForSharingRetry(error, retryUntil)) continue;
      }
      throw failure('Antigravity caller correlation entry could not be claimed.', 'caller_unverified', { application: 'antigravity' });
    }
  }
}

function normalizeToolCallId(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 256).trim() : '';
}

// Denials must never participate in argument/session fallback, including on old
// readers. Keep them outside the positive PreToolUse namespace through retries.
export function recordDeniedAntigravityCall({ stateDir, toolCallId, toolName, argsHash, now = Date.now() } = {}) {
  const normalizedToolCallId = normalizeToolCallId(toolCallId) || undefined;
  const normalizedTool = normalizeBridgeToolName(toolName) || undefined;
  const normalizedArgsHash = typeof argsHash === 'string' && /^[a-f0-9]{64}$/.test(argsHash) ? argsHash : undefined;
  if (!normalizedToolCallId && !(normalizedTool && normalizedArgsHash)) return;
  const recordedAt = Number.isSafeInteger(now) && now > 0 ? now : Date.now();
  const payload = `${JSON.stringify({
    schemaVersion: 1,
    ...(normalizedToolCallId ? { toolCallId: normalizedToolCallId } : {}),
    ...(normalizedTool ? { toolName: normalizedTool } : {}),
    ...(normalizedArgsHash ? { argsHash: normalizedArgsHash } : {}),
    recordedAt,
  })}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_EVENT_BYTES) return;
  const { dir } = ensureCallersDir(stateDir);
  const name = ['denied', String(recordedAt).padStart(13, '0'), crypto.randomBytes(6).toString('hex')].join('-');
  writeEventFileAtomic(dir, name + '.json', payload);
  pruneCallersDir(dir, recordedAt);
}

export function recordAntigravityCaller({
  stateDir,
  conversationId,
  toolCallId,
  toolName,
  argsHash,
  cwd,
  event = 'PreInvocation',
  now = Date.now(),
} = {}) {
  const validId = validateConversationOwner(conversationId);
  const normalizedEvent = typeof event === 'string' && event.trim() ? event.trim().slice(0, 64) : 'PreInvocation';
  const isPtu = normalizedEvent === 'PreToolUse';
  let normalizedTool;
  if (isPtu) {
    normalizedTool = normalizeBridgeToolName(toolName);
    if (!normalizedTool) {
      throw failure('Antigravity PreToolUse caller record must name an allowlisted bridge tool.', 'invalid_argument');
    }
  }

  const { dir } = ensureCallersDir(stateDir);
  const recordedAt = Number.isSafeInteger(now) && now > 0 ? now : Date.now();
  const normalizedToolCallId = isPtu ? normalizeToolCallId(toolCallId) : '';
  const entry = {
    schemaVersion: 1,
    conversationId: validId,
    ...(normalizedToolCallId ? { toolCallId: normalizedToolCallId } : {}),
    ...(isPtu && normalizedTool ? { toolName: normalizedTool } : {}),
    ...(isPtu && typeof argsHash === 'string' && /^[a-f0-9]{64}$/.test(argsHash) ? { argsHash } : {}),
    ...(typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim().slice(0, 1024) } : {}),
    event: normalizedEvent,
    recordedAt,
  };

  const serialized = `${JSON.stringify(entry)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_EVENT_BYTES) {
    throw failure('Antigravity caller correlation entry exceeds its size limit.', 'state_unavailable');
  }

  const targetName = isPtu
    ? `ptu-${String(recordedAt).padStart(13, '0')}-${crypto.randomBytes(6).toString('hex')}.json`
    : `ses-${crypto.createHash('sha256').update(validId).digest('hex').slice(0, 16)}.json`;

  writeEventFileAtomic(dir, targetName, serialized);
  pruneCallersDir(dir, recordedAt);
  return entry;
}

function callerEntriesAtReceipt(stateDir, signal, now, receivedAt, mode = 'all') {
  // The hook runs before the MCP request. While this call waited in the queue another
  // conversation may have recorded the same arguments or reused a call ID.
  const cutoff = Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, now) : now;
  return readCallerEntries(stateDir, signal, mode).filter(entry =>
    entry.recordedAt <= cutoff && isFresh(entry, now, CALLER_TTL_MS));
}

function exactToolMatches(entries, toolCallId, toolName) {
  const matches = entries.filter(entry => entry.toolCallId === toolCallId);
  if (toolName && matches.some(entry => !matchesToolName(entry.toolName, toolName))) {
    throw failure('The Antigravity caller hook recorded a different tool for this call ID.',
      'caller_unverified', { application: 'antigravity' });
  }
  return matches.sort((left, right) => right.recordedAt - left.recordedAt || right.filename.localeCompare(left.filename));
}

function matchExactToolCallId(ptuEntries, requestedToolCallId, toolName, consume, signal, onBeforeClaim) {
  const matches = exactToolMatches(ptuEntries, requestedToolCallId, toolName);
  const distinct = [...new Set(matches.map(entry => entry.conversationId))];
  if (distinct.length > 1) {
    throw failure('Conflicting Antigravity conversations matched this tool call ID.', 'caller_unverified', { application: 'antigravity' });
  }
  if (distinct.length === 1) {
    const conversationId = validateConversationOwner(distinct[0]);
    if (!consume) {
      return { matched: { conversationId, match: 'toolCallId' }, consumedByRace: false };
    }
    onBeforeClaim?.(conversationId);
    for (const candidate of matches) {
      if (claimPtuFile(candidate.filePath, signal)) {
        return { matched: { conversationId, match: 'toolCallId' }, consumedByRace: false };
      }
    }
    // Every matching file was already consumed by a concurrent call; never fall through to Step 2.
    return { matched: null, consumedByRace: true };
  }
  return { matched: null, consumedByRace: false };
}

function findMatchingPtuByToolArgs(ptuEntries, { requestedToolCallId, toolName, argsHash, toolArgsNow }) {
  if (typeof toolName !== 'string' || !toolName.trim() || typeof argsHash !== 'string' || !argsHash) return [];
  return ptuEntries
    .filter(entry =>
      entry.event === 'PreToolUse' &&
      isFresh(entry, toolArgsNow, TOOL_ARGS_TTL_MS) &&
      matchesToolName(entry.toolName, toolName) &&
      entry.argsHash === argsHash &&
      (!requestedToolCallId || !entry.toolCallId || entry.toolCallId === requestedToolCallId),
    )
    .sort((left, right) => left.recordedAt - right.recordedAt || left.filename.localeCompare(right.filename));
}

function findMatchingDenialsByToolArgs(denials, { requestedToolCallId, toolName, argsHash, toolArgsNow }) {
  if (typeof toolName !== 'string' || !toolName.trim() || typeof argsHash !== 'string' || !argsHash) return [];
  const normalizedTool = normalizeBridgeToolName(toolName);
  if (!normalizedTool) return [];
  return denials
    .filter(entry =>
      isFresh(entry, toolArgsNow, TOOL_ARGS_TTL_MS) &&
      matchesToolName(entry.toolName, normalizedTool) &&
      entry.argsHash === argsHash &&
      (!requestedToolCallId || !entry.toolCallId || entry.toolCallId === requestedToolCallId),
    )
    .sort((left, right) => left.recordedAt - right.recordedAt || left.filename.localeCompare(right.filename));
}

function stripSingleDenialToolArgs(entry) {
  if (!entry?.filePath || !entry.filename || !entry.toolCallId) return false;
  if (entry.toolName === undefined && entry.argsHash === undefined) return false;
  const stripped = {
    schemaVersion: 1,
    toolCallId: entry.toolCallId,
    ...(typeof entry.event === 'string' && entry.event ? { event: entry.event } : {}),
    recordedAt: entry.recordedAt,
  };
  try {
    if (!fs.existsSync(entry.filePath)) return false;
    writeEventFileAtomic(path.dirname(entry.filePath), entry.filename, `${JSON.stringify(stripped)}\n`);
    return true;
  } catch {
    // Best-effort strip; the exact-ID subagent denial still proceeds.
    return false;
  }
}

function stripDenialToolArgs(entries) {
  for (const entry of entries) {
    stripSingleDenialToolArgs(entry);
  }
}

function resolveToolArgsDenialCollision(matchingDenials, matchingPtu, consume, signal) {
  if (matchingDenials.length === 0) return false;
  if (matchingPtu.length > 0) {
    if (!consume) throw ambiguousSubagentToolArgs();
    // Do NOT delete denied-*.json while any competing matching ptu-*.json remains.
    // Atomically invalidate one competing ptu-*.json so a concurrent subagent cannot inherit it.
    for (const candidate of matchingPtu) {
      if (claimPtuFile(candidate.filePath, signal)) {
        throw ambiguousSubagentToolArgs();
      }
    }
    // Every competing ptu-*.json was already consumed concurrently; fall through to claim denied-*.json.
    for (const candidate of matchingDenials) {
      if (claimPtuFile(candidate.filePath, signal)) return true;
    }
    throw ambiguousSubagentToolArgs();
  }
  if (!consume) return true;
  for (const candidate of matchingDenials) {
    if (claimPtuFile(candidate.filePath, signal)) return true;
  }
  throw ambiguousSubagentToolArgs();
}

export function lookupAntigravityCaller({
  stateDir,
  toolCallId,
  toolName,
  argsHash,
  now = Date.now(),
  receivedAt,
  signal,
  allowSessionFallback = true,
  consume = true,
  throwOnClaimRace = false,
  onBeforeClaim,
} = {}) {
  throwIfStopped(signal);
  const entries = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, allowSessionFallback ? 'all' : 'ptu');
  const ptuEntries = entries.filter(entry => entry.kind === 'ptu');
  const requestedToolCallId = normalizeToolCallId(toolCallId);
  const toolArgsNow = Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, now) : now;

  // 1. Exact toolCallId match (atomic single-use consumption on match)
  if (requestedToolCallId) {
    const exactDenials = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'denied')
      .filter(entry => entry.toolCallId === requestedToolCallId);
    if (exactDenials.length > 0) {
      if (consume) stripDenialToolArgs(exactDenials);
      throw subagentDenied();
    }
    const exactResult = matchExactToolCallId(ptuEntries, requestedToolCallId, toolName, consume, signal, onBeforeClaim);
    if (exactResult.matched) return exactResult.matched;
    if (exactResult.consumedByRace) {
      if (throwOnClaimRace) {
        throw failure(
          'Antigravity caller evidence was already consumed by a concurrent call.',
          'caller_unverified',
          { application: 'antigravity' },
        );
      }
      return null;
    }
  }

  // 2. Fresh PreToolUse match on (toolName, argsHash) within tighter TOOL_ARGS_TTL_MS (atomic single-use)
  if (typeof toolName === 'string' && toolName.trim() && typeof argsHash === 'string' && argsHash) {
    const matches = findMatchingPtuByToolArgs(ptuEntries, {
      requestedToolCallId,
      toolName,
      argsHash,
      toolArgsNow,
    });
    const denials = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'denied');
    const matchingDenials = findMatchingDenialsByToolArgs(denials, {
      requestedToolCallId,
      toolName,
      argsHash,
      toolArgsNow,
    });
    if (resolveToolArgsDenialCollision(matchingDenials, matches, consume, signal)) {
      throw subagentDenied();
    }
    const distinct = [...new Set(matches.map(entry => entry.conversationId))];
    if (distinct.length > 1) {
      throw failure('Multiple Antigravity conversations matched the same tool call arguments; caller is ambiguous.', 'caller_unverified', { application: 'antigravity' });
    }
    if (distinct.length === 1) {
      const conversationId = validateConversationOwner(distinct[0]);
      if (!consume) {
        return { conversationId, match: 'toolArgs' };
      }
      onBeforeClaim?.(conversationId);
      for (const candidate of matches) {
        if (claimPtuFile(candidate.filePath, signal)) {
          return { conversationId, match: 'toolArgs' };
        }
      }
      // Every matching file was already consumed by a concurrent call; fail closed.
      throw failure(
        'Antigravity caller evidence was already consumed by a concurrent call.',
        'caller_unverified',
        { application: 'antigravity' },
      );
    }
  }

  // 3. Unique active conversation across all fresh entries within TTL (NEVER used for send / list_deliveries)
  if (!allowSessionFallback || entries.length === 0) return null;
  const distinctActive = [...new Set(entries.map(entry => entry.conversationId))];
  if (distinctActive.length === 1) return { conversationId: validateConversationOwner(distinctActive[0]), match: 'session' };
  if (distinctActive.length > 1) {
    throw failure(
      'Multiple Antigravity conversations are active simultaneously; caller identity cannot be uniquely verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }
  return null;
}

const TOOL_CALL_ID_KEYS = [
  'antigravity.google/tool_call_id',
  'antigravity/toolCallId',
  'com.google.antigravity/toolCallId',
  'toolCallId',
  'tool_call_id',
  'toolUseId',
  'tool_use_id',
];

function extractMetaToolCallIds(metadata) {
  const ids = new Set();
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return ids;
  for (const key of TOOL_CALL_ID_KEYS) {
    if (!Object.hasOwn(metadata, key)) continue;
    const id = normalizeToolCallId(metadata[key]);
    if (id) ids.add(id);
  }
  return ids;
}

function cleanupMetadataRejectedSubagentDenial({ stateDir, metaIds, toolName, argsHash, now, receivedAt, signal }) {
  const normalizedTool = typeof toolName === 'string' && toolName.trim() ? normalizeBridgeToolName(toolName) : null;
  const hasToolArgs = Boolean(normalizedTool && typeof argsHash === 'string' && argsHash);
  if ((!metaIds || metaIds.size === 0) && !hasToolArgs) return;
  try {
    const denials = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'denied');
    if (denials.length === 0) return;
    if (metaIds && metaIds.size > 0) {
      const exactDenials = denials.filter(entry => entry.toolCallId && metaIds.has(entry.toolCallId));
      if (exactDenials.length > 0) {
        stripDenialToolArgs(exactDenials);
        return;
      }
    }
    if (!hasToolArgs) return;
    const toolArgsNow = Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, now) : now;
    const matchingDenials = denials
      .filter(entry =>
        isFresh(entry, toolArgsNow, TOOL_ARGS_TTL_MS) &&
        matchesToolName(entry.toolName, normalizedTool) &&
        entry.argsHash === argsHash &&
        (!metaIds || metaIds.size === 0 || !entry.toolCallId || metaIds.has(entry.toolCallId)),
      )
      .sort((left, right) => left.recordedAt - right.recordedAt || left.filename.localeCompare(right.filename));
    for (const candidate of matchingDenials) {
      if (candidate.toolCallId) {
        if (stripSingleDenialToolArgs(candidate)) return;
      } else if (claimPtuFile(candidate.filePath, signal)) {
        return;
      }
    }
  } catch {
    // Best-effort cleanup: never mask the subagent access_denied rejection.
  }
}

function metaToolCallId(metadata, { stateDir, signal, now, receivedAt } = {}) {
  const ids = extractMetaToolCallIds(metadata);
  if (ids.size === 0) return undefined;
  const exactDenials = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'denied')
    .filter(entry => entry.toolCallId && ids.has(entry.toolCallId));
  if (exactDenials.length > 0) {
    stripDenialToolArgs(exactDenials);
    throw subagentDenied();
  }
  if (ids.size > 1) {
    throw failure(
      'Conflicting Antigravity tool call IDs in MCP metadata; caller identity cannot be uniquely verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }
  return [...ids][0];
}

function verifyMetaExactToolCall({
  stateDir,
  conversationId,
  toolCallId,
  toolName,
  now = Date.now(),
  receivedAt,
  signal,
} = {}) {
  throwIfStopped(signal);
  const requestedToolCallId = normalizeToolCallId(toolCallId);
  if (!requestedToolCallId) return { verified: false, consumedByRace: false };
  let entries;
  try {
    entries = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'ptu');
  } catch {
    throwIfStopped(signal);
    return { verified: false, consumedByRace: false };
  }
  const ptuEntries = entries.filter(entry => entry.kind === 'ptu');
  if (ptuEntries.length === 0) return { verified: false, consumedByRace: false };
  const matches = exactToolMatches(ptuEntries, requestedToolCallId, toolName);
  if (matches.length === 0) return { verified: false, consumedByRace: false };
  if (matches.some(entry => entry.conversationId !== conversationId)) {
    throw failure(
      'The Antigravity caller hook conflicts with MCP caller metadata; caller identity cannot be uniquely verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }
  for (const candidate of matches) {
    if (claimPtuFile(candidate.filePath, signal)) {
      return { verified: true, consumedByRace: false };
    }
  }
  return { verified: false, consumedByRace: true };
}

function reconcileMetaHookEntry({
  stateDir,
  conversationId,
  toolCallId,
  toolName,
  argsHash,
  now = Date.now(),
  receivedAt,
  signal,
} = {}) {
  throwIfStopped(signal);
  let entries;
  try {
    entries = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'ptu');
  } catch {
    throwIfStopped(signal);
    return;
  }
  if (entries.length === 0) return;
  const ptuEntries = entries.filter(entry => entry.kind === 'ptu');
  if (ptuEntries.length === 0) return;
  const requestedToolCallId = normalizeToolCallId(toolCallId);
  const toolArgsNow = Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, now) : now;

  // Step 2: Best-effort consumption of a matching PreToolUse entry belonging to conversationId
  // (exact toolCallId verification and denial matching have already run).
  if (typeof toolName === 'string' && toolName.trim() && typeof argsHash === 'string' && argsHash) {
    const matches = ptuEntries
      .filter(entry =>
        entry.conversationId === conversationId &&
        entry.event === 'PreToolUse' &&
        isFresh(entry, toolArgsNow, TOOL_ARGS_TTL_MS) &&
        matchesToolName(entry.toolName, toolName) &&
        entry.argsHash === argsHash &&
        (!requestedToolCallId || !entry.toolCallId || entry.toolCallId === requestedToolCallId),
      )
      .sort((left, right) => left.recordedAt - right.recordedAt || left.filename.localeCompare(right.filename));
    for (const candidate of matches) {
      try {
        if (claimPtuFile(candidate.filePath, signal)) return;
      } catch {
        throwIfStopped(signal);
        return;
      }
    }
  }
}

function consumeMatchingDeniedCall({ stateDir, toolCallId, toolName, argsHash, now, receivedAt, signal }) {
  if (typeof toolName !== 'string' || !toolName.trim() || typeof argsHash !== 'string' || !argsHash) return false;
  const normalizedTool = normalizeBridgeToolName(toolName);
  if (!normalizedTool) return false;
  const requestedToolCallId = normalizeToolCallId(toolCallId);
  const toolArgsNow = Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, now) : now;
  const denials = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'denied');
  if (denials.length === 0) return false;
  const matchingDenials = findMatchingDenialsByToolArgs(denials, {
    requestedToolCallId,
    toolName: normalizedTool,
    argsHash,
    toolArgsNow,
  });
  if (matchingDenials.length === 0) return false;
  const ptuEntries = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'ptu')
    .filter(entry => entry.kind === 'ptu');
  const matchingPtu = findMatchingPtuByToolArgs(ptuEntries, {
    requestedToolCallId,
    toolName: normalizedTool,
    argsHash,
    toolArgsNow,
  });
  return resolveToolArgsDenialCollision(matchingDenials, matchingPtu, true, signal);
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function assertHookMatchesEnvId(env, conversationId, platform = process.platform) {
  const rawEnvId = readEnvLast(env, 'ANTIGRAVITY_CONVERSATION_ID', platform);
  if (!rawEnvId) return;
  const envId = validateConversationOwner(
    rawEnvId,
    'Invalid ANTIGRAVITY_CONVERSATION_ID environment variable.',
  );
  if (envId !== conversationId) {
    throw failure(
      'The Antigravity caller hook conflicts with ANTIGRAVITY_CONVERSATION_ID; caller identity cannot be uniquely verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }
}

export async function resolveAntigravityCaller({
  metadata = {},
  env = process.env,
  stateDir,
  toolName,
  args,
  signal,
  antigravity,
  antigravityClient = false,
  verify = false,
  allowSessionFallback,
  now = Date.now(),
  receivedAt,
  platform = process.platform,
} = {}) {
  throwIfStopped(signal);
  const metaIds = extractMetaToolCallIds(metadata);
  const argsHash = toolName
    ? (args && typeof args === 'object' && !Array.isArray(args)
      ? hashAntigravityArgs(args)
      : (args === undefined || args === null ? hashAntigravityArgs({}) : undefined))
    : undefined;
  const rethrowWithDenialCleanup = error => {
    if (error?.reason === 'access_denied' && error?.subagent === true) {
      cleanupMetadataRejectedSubagentDenial({
        stateDir,
        metaIds,
        toolName,
        argsHash,
        now,
        receivedAt,
        signal,
      });
    }
    throw error;
  };
  try {
    assertNotAntigravitySubagent(metadata);
  } catch (error) {
    rethrowWithDenialCleanup(error);
  }
  const toolCallId = metaToolCallId(metadata, { stateDir, signal, now, receivedAt });
  let conversationId = null;
  let source = null;

  // Priority 1: Per-call MCP _meta
  if (extractMetaCandidates(metadata).present) {
    try {
      conversationId = antigravityConversationId(metadata);
    } catch (error) {
      rethrowWithDenialCleanup(error);
    }
    source = 'meta';
  }

  const effectiveSessionFallback = allowSessionFallback ?? !SESSION_FALLBACK_DISALLOWED_TOOLS.has(toolName);
  const envClient = readEnvLast(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform);
  const envLsAddress = readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
  const envCsrfToken = readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform);
  const envConversationId = readEnvLast(env, 'ANTIGRAVITY_CONVERSATION_ID', platform);
  const checkEnvId = id => assertHookMatchesEnvId(env, id, platform);

  // Priority 2: Hook correlation store (only when explicitly configured as Antigravity client or LS env present)
  const allowHookStore = Boolean(antigravityClient || envClient === 'antigravity' || envLsAddress);

  // When a non-denied toolCallId is present, check for an exact toolCallId match in ptu-*.json FIRST
  // before falling back to (toolName, argsHash) denial matching, so an unrelated subagent denied-*.json
  // lacking toolCallId cannot falsely deny a main call whose own toolCallId matches its ptu-*.json.
  let exactToolCallConsumedByRace = false;
  let exactMetaToolCallVerified = false;
  let exactToolCallVerifiedForEnv = false;
  if (source === 'meta') {
    const metaExact = verifyMetaExactToolCall({
      stateDir,
      conversationId,
      toolCallId,
      toolName,
      now,
      receivedAt,
      signal,
    });
    exactMetaToolCallVerified = metaExact.verified;
    exactToolCallConsumedByRace = metaExact.consumedByRace;
  } else if (!conversationId && toolCallId && (allowHookStore || envConversationId)) {
    const ptuEntries = callerEntriesAtReceipt(stateDir, signal, now, receivedAt, 'ptu')
      .filter(entry => entry.kind === 'ptu');
    const exactResult = matchExactToolCallId(ptuEntries, toolCallId, toolName, true, signal, checkEnvId);
    if (exactResult.matched) {
      checkEnvId(exactResult.matched.conversationId);
      if (allowHookStore) {
        conversationId = exactResult.matched.conversationId;
        source = 'hook';
      } else {
        exactToolCallVerifiedForEnv = true;
      }
    } else if (exactResult.consumedByRace) {
      exactToolCallConsumedByRace = true;
    }
  }

  const exactToolCallVerified = exactMetaToolCallVerified || exactToolCallVerifiedForEnv || source === 'hook';
  if (!exactToolCallVerified && consumeMatchingDeniedCall({
    stateDir,
    toolCallId,
    toolName,
    argsHash,
    now,
    receivedAt,
    signal,
  })) {
    throw subagentDenied();
  }

  if (exactToolCallConsumedByRace) {
    throw failure(
      'This Antigravity tool call ID was already consumed by a concurrent call; caller identity could not be verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }

  if (source === 'meta' && allowHookStore && !exactMetaToolCallVerified) {
    reconcileMetaHookEntry({
      stateDir,
      conversationId,
      toolCallId,
      toolName,
      argsHash,
      now,
      receivedAt,
      signal,
    });
  } else if (!conversationId && allowHookStore) {
    const matched = lookupAntigravityCaller({
      stateDir,
      toolCallId,
      toolName,
      argsHash,
      now,
      receivedAt,
      signal,
      allowSessionFallback: effectiveSessionFallback,
      throwOnClaimRace: true,
      onBeforeClaim: checkEnvId,
    });
    if (matched) {
      // Check env.ANTIGRAVITY_CONVERSATION_ID conflict across ALL hook match modes (toolCallId, toolArgs, AND session).
      checkEnvId(matched.conversationId);
      conversationId = matched.conversationId;
      source = 'hook';
    } else if (!effectiveSessionFallback && envConversationId) {
      // Even when session fallback is disallowed for send/list_deliveries, a conflicting fresh hook session
      // must still refuse a mismatched startup ANTIGRAVITY_CONVERSATION_ID instead of silently trusting env.
      const envId = validateConversationOwner(
        envConversationId,
        'Invalid ANTIGRAVITY_CONVERSATION_ID environment variable.',
      );
      const sessionMatch = lookupAntigravityCaller({
        stateDir,
        now,
        receivedAt,
        signal,
        allowSessionFallback: true,
        consume: false,
      });
      if (sessionMatch && sessionMatch.conversationId !== envId) {
        throw failure(
          'The Antigravity caller hook conflicts with ANTIGRAVITY_CONVERSATION_ID; caller identity cannot be uniquely verified.',
          'caller_unverified',
          { application: 'antigravity' },
        );
      }
    }
  }

  // Priority 3: Explicit env.ANTIGRAVITY_CONVERSATION_ID
  if (!conversationId && envConversationId) {
    conversationId = validateConversationOwner(
      envConversationId,
      'Invalid ANTIGRAVITY_CONVERSATION_ID environment variable.',
    );
    source = 'env';
  }

  if (!conversationId) {
    if (hasAntigravitySubagentMetadata(metadata)) {
      throw subagentDenied();
    }
    if (allowHookStore && !effectiveSessionFallback) {
      throw failure(
        'No matching Antigravity PreToolUse hook verified this tool call; caller identity cannot be confirmed.',
        'caller_unverified',
        { application: 'antigravity', unidentified: true },
      );
    }
    throw failure(
      'Could not identify the calling Antigravity conversation. Configure Antigravity caller hooks or per-call metadata.',
      'caller_invalid',
      { application: 'antigravity', unidentified: true },
    );
  }

  assertNotAntigravitySubagent(metadata, conversationId);

  // Live subagent enforcement runs whenever an LS/host endpoint exists (even when verify is false);
  // strict existence/archive verification applies only when verify is true.
  const hasDirectAuthoritative = Boolean(antigravity?.get) ||
    Boolean(envLsAddress && envCsrfToken);
  const hasEndpoint = hasDirectAuthoritative ||
    (await getAntigravityHosts({ stateDir, signal }).catch(() => {
      throwIfStopped(signal);
      return [];
    })).length > 0;
  if (hasEndpoint) {
    try {
      const conv = await getAntigravityConversation({ stateDir, env, conversationId, signal, antigravity, forCaller: true, platform });
      if (conv?.isSubagent) {
        throw subagentDenied();
      }
    } catch (error) {
      throwIfStopped(signal);
      if (error?.isSubagent === true) throw subagentDenied();
      if (error?.reason === 'caller_unverified') throw error;
      if (error?.reason === 'access_denied' && error?.subagent) {
        throw error;
      }
      if (verify) {
        if (error?.reason === 'access_denied' || error?.reason === 'state_busy') {
          throw error;
        }
        if (error.reason === 'route_unavailable' || error.reason === 'route_unverified') {
          // If LS/host is unreachable or timed out, do not block outbound calls on verified metadata/hook ID.
        } else if (error.reason === 'target_unavailable') {
          // Shared antigravity-host.json proxies may only cover a subset of open surfaces:
          // reject explicit archived: true everywhere, and treat not_found from a shared proxy as inconclusive.
          if ((hasDirectAuthoritative && !error.viaSharedHost) || error.archived === true) {
            throw callerInvalid('The calling Antigravity conversation does not exist or is archived.');
          }
        } else {
          throw callerInvalid(error.message || 'The calling Antigravity conversation could not be verified.');
        }
      }
      // When verify is false, fail open on route_unavailable, route_unverified, target_unavailable,
      // and non-subagent LS errors so bridge_doctor still diagnoses broken/401 hosts and synthetic
      // caller IDs on mock LS continue working cleanly.
    }
  }

  return { kind: 'antigravity', conversationId, source };
}
