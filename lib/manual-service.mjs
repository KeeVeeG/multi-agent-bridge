import { createHash, randomUUID } from 'node:crypto';
import { codexIdentity, executeBridgeTool } from './bridge-service.mjs';
import { beforeWrite, ensureCall, isCancelledError, setCallPhase, throwIfStopped, waitForSettlement } from './call-time.mjs';
import { collaboratorNotice, quoted } from './peer-framing.mjs';
import { sendToCodex } from './providers/codex/desktop.mjs';
import { DEFAULT_PANEL_APP, getPeerProvider, PEER_PROVIDER_IDS } from './providers/index.mjs';
import { publicDelivery } from './delivery.mjs';
import { createManualCatalogBudget, manualLedgerPaths, manualRecordKey, readManualEntries, readManualEntry, updateManualEntry, visitManualPage, visitManualRecords } from './manual-ledger.mjs';
import { REASONS, errorOutcome, failure, isRetryableFailedOutcome, outcome } from './outcome.mjs';
import { routedRecord, repairSettlement } from './call-store.mjs';
import { defaultStateDir, interruptedSend, ledgerAt, ownerId, processAlive } from './store.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const writerId = randomUUID();
const active = new Set();
const receipts = new Map();
const MAX_DEFERRED_RECEIPTS = 256;
let drainTimer;
let draining = false;
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) &&
  value !== 'prototype' && !Object.hasOwn(Object.prototype, value);

function resolveProvider(app = DEFAULT_PANEL_APP) {
  const provider = getPeerProvider(app);
  if (!provider) {
    const supported = PEER_PROVIDER_IDS.map(id => `"${id}"`).join(', ');
    throw failure(`app must be one of ${supported}.`, 'invalid_argument');
  }
  return provider;
}

function resolveManualTarget(args) {
  const provider = resolveProvider(args.app ?? DEFAULT_PANEL_APP);
  if (args.session_id !== undefined && args.target_id !== undefined && args.session_id !== args.target_id) {
    throw failure('session_id and target_id must match when both are provided.', 'invalid_argument');
  }
  const rawId = args.session_id ?? args.target_id;
  const label = provider.id === 'claude' ? 'Claude session ID' : `${provider.displayName} conversation ID`;
  requiredText(rawId, label, 512);
  const validated = provider.validateSend({ target_id: rawId });
  return { provider, recipientId: validated.to.id };
}

function requiredText(value, name, maximum) {
  if (typeof value !== 'string' || !value.trim()) throw failure(`${name} must be nonempty text.`, 'invalid_argument');
  // U208: name the exact obstacle; the panel shows it beside the draft it keeps.
  if (value.includes('\0')) throw failure(`${name} contains a NUL character (U+0000). Remove it and send again.`, 'invalid_argument');
  const bytes = Buffer.byteLength(value);
  if (bytes > maximum) throw failure(`${name} is ${bytes} UTF-8 bytes; the limit is ${maximum}. Shorten it and send again.`, 'invalid_argument');
  return value;
}

function ledgerPaths(stateDir, threadId, provider) {
  ownerId(threadId);
  if (/[\r\n]/.test(threadId)) throw new Error('Invalid verified Codex task ID.');
  return manualLedgerPaths(stateDir, threadId, hash(threadId), provider.id, provider.direction);
}

const routeFor = (owner, app, recipient) => ({ from: { kind: 'codex', id: owner }, to: { kind: app, id: recipient } });
const fingerprintFor = (direction, route, message) => hash(JSON.stringify({ direction, message, route }));

export function manualMessageMatches({ threadId, app, direction }, record, message) {
  return typeof message === 'string' && fingerprintFor(direction, routeFor(threadId, app, record.session_id), message) === record.fingerprint;
}

function checked(record, key, paths, includeMessage = true) {
  if (record === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/.test(key) || !object(record) || !safeId(record.message_id) ||
      (record.app !== undefined && typeof record.app !== 'string') || (record.app ?? DEFAULT_PANEL_APP) !== paths.app ||
      typeof record.session_id !== 'string' || !record.session_id.trim() || Buffer.byteLength(record.session_id) > 512 ||
      manualRecordKey(paths.app, record.session_id, record.message_id) !== key || !/^[a-f0-9]{64}$/.test(record.fingerprint) || record.manual !== true ||
      !['sending', 'submitted', 'failed', 'uncertain'].includes(record.send_status) ||
      !['pending', 'submitted', 'failed', 'uncertain'].includes(record.notice_status) ||
      typeof record.notice_attempted !== 'boolean' || !Number.isSafeInteger(record.sender_pid) || record.sender_pid <= 0 ||
      (record.notice_retryable !== undefined && typeof record.notice_retryable !== 'boolean') ||
      !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !Number.isSafeInteger(record.updatedAt)) {
    throw new Error('Manual bridge records contain an invalid delivery entry.');
  }
  if (includeMessage && record.message !== undefined) checkedMessage(paths, record, record.message);
  return record;
}

function checkedMessage(paths, record, message) {
  if (typeof message !== 'string' || !message.trim() || message.includes('\0') || Buffer.byteLength(message) > 65536) {
    throw new Error('Saved manual message is not valid text.');
  }
  if (!manualMessageMatches(paths, record, message)) {
    throw new Error('Saved manual message does not match its delivery entry.');
  }
  return message;
}

function beginAttempt(record, attempts) {
  const token = randomUUID();
  attempts.add(token);
  active.add(token);
  return Object.assign(record, { sender_pid: process.pid, writer_id: writerId, attempt_id: token, updatedAt: Date.now() });
}

function interrupted(record) {
  // Wall timestamps are display data. We can also recognize a locally finished
  // attempt without assuming that a different runtime sharing our PID is ours, or that a
  // released writer's claim, which keeps our token beside its own PID, is our attempt (R3D04).
  return !processAlive(record.sender_pid) ||
    (record.writer_id === writerId && record.sender_pid === process.pid && !active.has(record.attempt_id));
}

// For an overflow shadow, interruption evidence comes from the writer of the notice.
function markInterruptedNotice(record, attempt = record) {
  if (record.notice_status === 'pending' && record.notice_attempted && interrupted(attempt)) {
    record.notice_status = 'uncertain'; record.notice_retryable = false;
  }
}

function pendingReceipt(paths, record) {
  const receipt = record.writer_id === writerId && record.sender_pid === process.pid && receipts.get(record.attempt_id);
  return receipt && receipt.app === paths.app && receipt.owner === paths.threadId && receipt.session === record.session_id &&
    receipt.id === record.message_id && receipt.fingerprint === record.fingerprint ? receipt : undefined;
}

function recoverReceipt(paths, record) {
  const receipt = pendingReceipt(paths, record);
  return receipt ? { ...record, ...receipt.patch } : record;
}

function project(paths, record, legacy) {
  const visible = { ...recoverReceipt(paths, record) };
  if (record.notice_retryable !== true) visible.notice_retryable = false;
  if (visible.send_status === 'sending' && interrupted(visible)) visible.send_status = 'uncertain';
  // An old process may have managed to fit a shadow for this overflow ID later.
  // Only its shared v1 shadow can contain a notice attempt for the overflow ID.
  const oldNotice = legacy?.fingerprint === visible.fingerprint && legacy.notice_attempted ? legacy : undefined;
  if (oldNotice) {
    for (const field of ['notice_status', 'notice_attempted', 'notice_reason', 'notice_error']) visible[field] = oldNotice[field];
    visible.notice_retryable = false; // A 1.1 overflow record cannot claim this 1.0.x notice slot.
  }
  markInterruptedNotice(visible, oldNotice ?? visible);
  if (unclaimedNotice(visible)) visible.notice_retryable = true;
  return visible;
}

/** Q04: the sender stopped after Claude took the message and before it claimed the owner notice.
 * The durable, never-attempted claim makes one explicit notice attempt safe. */
const unclaimedNotice = record => record.send_status === 'submitted' && record.notice_status === 'pending' &&
  record.notice_attempted === false && !record.overflow && interrupted(record);

/** Only a verified runtime owner may select threadId. Reads create no directories.
 * Catalogs can omit bodies; a conversation can request just its peer, and load
 * only bodies it cannot recover from primary history. Missing text stays absent. */
export function readManualRecords({ stateDir, threadId, app, sessionId, includeMessage = true, signal, maxFiles, maxBytes, budget }) {
  if (signal !== undefined || maxFiles !== undefined || maxBytes !== undefined || budget !== undefined) {
    return readManualCatalog({ stateDir, threadId, app, sessionId, includeMessage, signal, maxFiles, maxBytes, budget })
      .then(result => result.records);
  }
  if (app !== undefined) {
    const provider = resolveProvider(app);
    return projectRecords(ledgerPaths(stateDir, threadId, provider), sessionId, includeMessage);
  }
  if (sessionId !== undefined) {
    const provider = resolveProvider(DEFAULT_PANEL_APP);
    return projectRecords(ledgerPaths(stateDir, threadId, provider), sessionId, includeMessage);
  }
  const rows = [];
  for (const peerId of PEER_PROVIDER_IDS) {
    const provider = resolveProvider(peerId);
    rows.push(...projectRecords(ledgerPaths(stateDir, threadId, provider), undefined, includeMessage));
  }
  return rows;
}

export async function readManualCatalog({ stateDir, threadId, app, sessionId, includeMessage = true, signal, maxFiles, maxBytes, budget }) {
  const rows = [];
  let incomplete = false;
  const scanBudget = budget ?? createManualCatalogBudget({ maxFiles, maxBytes });
  const providers = app !== undefined
    ? [resolveProvider(app)]
    : sessionId !== undefined
      ? [resolveProvider(DEFAULT_PANEL_APP)]
      : PEER_PROVIDER_IDS.map(resolveProvider);
  for (const provider of providers) {
    const paths = ledgerPaths(stateDir, threadId, provider);
    const result = await visitManualRecords(
      paths,
      { sessionId, signal, maxFiles, maxBytes, budget: scanBudget },
      entry => projectEntry(paths, includeMessage, rows, entry),
    );
    if (result.incomplete) incomplete = true;
  }
  return { records: rows, incomplete };
}

export { createManualCatalogBudget };

export async function readManualPage({ stateDir, threadId, app = DEFAULT_PANEL_APP, sessionId, includeMessage = true, signal }) {
  const provider = resolveProvider(app);
  const paths = ledgerPaths(stateDir, threadId, provider);
  const rows = [];
  await visitManualPage(paths, sessionId, signal, entry => projectEntry(paths, includeMessage, rows, entry));
  return rows;
}

function projectRecords(paths, sessionId, includeMessage) {
  const rows = [];
  for (const entry of readManualEntries(paths, sessionId)) projectEntry(paths, includeMessage, rows, entry)?.();
  return rows;
}

function projectEntry(paths, includeMessage, rows, [key, record, legacy, loadMessage]) {
  const visible = project(paths, checked(record, key, paths, false), checked(legacy, key, paths, false));
  delete visible.message;
  const row = structuredClone(visible);
  rows.push(row);
  if (typeof includeMessage === 'function' ? includeMessage(visible) : includeMessage) {
    return probe => {
      const message = loadMessage(probe);
      if (message !== undefined) row.message = checkedMessage(paths, record, message);
    };
  }
}

async function originalMessage(stateDir, route, id, signal, validate) {
  const owner = { stateDir, threadId: route.from.id };
  const original = await routedRecord(owner, route, id, signal);
  validate?.(original);
  // Reconcile the authoritative primary receipt under its exact attempt before interpreting the
  // shadow. This operation cannot call either transport, including when both receipts were lost.
  const resolved = await repairSettlement(ledgerAt(owner), original, signal);
  return resolved?.status === 'sending' && interruptedSend(resolved)
    ? { ...resolved, status: 'uncertain' }
    : resolved;
}

function primaryOutcome(args, record, { fresh, error }) {
  const saved = { id: args.message_id, status: record.send_status, ...(record.send_retry ? { retry: record.send_retry } : {}) };
  if (record.send_status === 'submitted') return outcome(fresh ? 'submitted' : 'already_submitted', { record: saved });
  if (record.send_status === 'sending') return outcome('in_flight', { record: saved });
  if (record.send_status === 'uncertain') return outcome(fresh ? 'delivery_unconfirmed' : 'prior_uncertain', { record: saved });
  return outcome(REASONS[record.send_reason] ? record.send_reason : (fresh && error ? errorOutcome(error).reason : 'prior_failed'), { record: saved });
}

function noticeOutcome(record) {
  if (record.notice_reason === 'settlement_failed') return outcome('settlement_failed');
  if (record.notice_status === 'submitted') return outcome('submitted');
  if (record.notice_status === 'failed') return outcome(REASONS[record.notice_reason] ? record.notice_reason : 'request_rejected',
    record.notice_retryable ? {} : { retry: 'inspect' });
  if (record.notice_status === 'uncertain') return outcome('delivery_unconfirmed');
  return record.notice_attempted ? outcome('in_flight') : undefined;
}

function resultFor(args, route, record, message, submittedDelivery, { fresh = false, error, primary, notice } = {}) {
  const delivery = submittedDelivery || publicDelivery(message || {
    id: args.message_id, route, message: args.message,
    createdAt: record.createdAt, updatedAt: record.updatedAt, status: record.send_status,
  });
  const posted = notice ?? noticeOutcome(record);
  return { delivery: { ...delivery, status: record.send_status,
    ...(record.error ? { error: record.error } : {}), manual: true }, manual: true,
  notice_status: record.notice_status, notice_retryable: record.notice_retryable === true,
  ...(record.notice_retryable ? { notice_retry_action: 'panel_retry_notice' } : {}),
  ...(record.notice_error ? { notice_error: record.notice_error } : {}),
  ...(record.overflow && record.notice_status === 'failed' && !record.notice_attempted ? { notice_omitted: true } : {}),
  outcome: primary ?? primaryOutcome(args, record, { fresh, error }), ...(posted ? { notice_outcome: posted } : {}) };
}

function noticeText(provider, recipientId, messageId, message) {
  return collaboratorNotice(`[User sent to ${provider.manualNoticeTarget(recipientId)}; bridge message ${quoted(messageId)}; context only]`, message, 'receipt');
}

const storageError = error => ['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'EIO'].includes(error?.code);
const stateAdvice = 'Check that the shared bridge state is writable and has free space.';
const stateFailure = () => failure(`${stateAdvice} Retry with the same message ID.`, 'state_unavailable');
const errorText = error => storageError(error) ? stateAdvice : String(error?.message ?? 'The bridge operation failed.').slice(0, 1024);

function receiptMatches(receipt, saved) {
  return Boolean(saved && saved.attempt_id === receipt.attempt_id && saved.fingerprint === receipt.fingerprint &&
    Object.entries(receipt.patch).every(([field, value]) => field === 'updatedAt' || saved[field] === value));
}

function deleteReceipt(attemptId, receipt) {
  if (receipts.get(attemptId) === receipt) receipts.delete(attemptId);
}

async function flushReceipt(attemptId, receipt) {
  const { paths, key } = receipt;
  try {
    const saved = await updateManualEntry(paths, key, entry => {
      const current = checked(entry, key, paths);
      return current && pendingReceipt(paths, current) === receipt ? recoverReceipt(paths, current) : current;
    }, { create: false, settle: true });
    if (saved && (saved.attempt_id !== attemptId || receiptMatches(receipt, saved))) {
      deleteReceipt(attemptId, receipt);
    }
    return;
  } catch { /* fall through to read-only verification */ }
  try {
    const saved = checked(readManualEntry(paths, key).record, key, paths);
    if (saved && (saved.attempt_id !== attemptId || receiptMatches(receipt, saved))) {
      deleteReceipt(attemptId, receipt);
    }
  } catch { /* retain until disk access is restored */ }
}

function scheduleReceiptDrain(ms = 1000) {
  if (drainTimer || draining || !receipts.size) return;
  drainTimer = setTimeout(async () => {
    drainTimer = undefined;
    draining = true;
    try {
      // Only terminal metadata is repaired; never invokes any send transport.
      // Repeated failures rotate to the back, mirroring lib/call-store.mjs.
      for (const [attemptId, receipt] of [...receipts].slice(0, 4)) {
        if (receipt.inFlight) continue;
        try { await flushReceipt(attemptId, receipt); } catch {}
        if (receipts.get(attemptId) === receipt) {
          receipts.delete(attemptId);
          receipts.set(attemptId, receipt);
        }
      }
    } finally {
      draining = false;
      scheduleReceiptDrain();
    }
  }, ms);
  drainTimer.unref?.();
}

function checkManualReceiptCapacity() {
  if (receipts.size >= MAX_DEFERRED_RECEIPTS) {
    throw failure('Bridge storage has unsaved manual delivery receipts. Restore write access and inspect the pending deliveries before sending.', 'state_unavailable', { manualCapacity: true });
  }
}

// Retain what the transport actually said, keyed to the exact persisted attempt.
// A replay may finish only this disk write, never the transport. A different
// process cannot recover a receipt that was never saved.
async function settle(paths, key, record, patch, signal) {
  setCallPhase(signal, 'settle');
  const receipt = {
    attempt_id: record.attempt_id,
    paths,
    key,
    app: paths.app,
    owner: paths.threadId,
    session: record.session_id,
    id: record.message_id,
    fingerprint: record.fingerprint,
    patch: { ...patch, updatedAt: Date.now() },
    inFlight: true,
  };
  receipts.set(record.attempt_id, receipt);
  const observed = { ...record, ...receipt.patch };
  const work = updateManualEntry(paths, key, entry => {
    const current = checked(entry, key, paths);
    return current && pendingReceipt(paths, current) === receipt ? recoverReceipt(paths, current) : current;
  }, { create: false, settle: true });
  work.then(
    saved => {
      receipt.inFlight = false;
      if (saved && (saved.attempt_id !== record.attempt_id || receiptMatches(receipt, saved))) {
        deleteReceipt(record.attempt_id, receipt);
      } else {
        scheduleReceiptDrain();
      }
    },
    () => {
      receipt.inFlight = false;
      if (receipts.get(record.attempt_id) === receipt) scheduleReceiptDrain();
    },
  );
  const supersededSubmitted = saved => Boolean(
    saved &&
    saved.attempt_id !== record.attempt_id &&
    saved.fingerprint === receipt.fingerprint &&
    receipt.patch.send_status === 'submitted' &&
    saved.send_status === 'submitted',
  );
  try {
    const saved = await waitForSettlement(work, signal);
    if (supersededSubmitted(saved)) {
      deleteReceipt(record.attempt_id, receipt);
      return { record: project(paths, saved), durable: true };
    }
    if (saved && (saved.attempt_id !== record.attempt_id || receiptMatches(receipt, saved))) {
      deleteReceipt(record.attempt_id, receipt);
    } else {
      scheduleReceiptDrain();
    }
    return { record: observed, durable: receiptMatches(receipt, saved) };
  } catch {
    // A commit may have succeeded before lock cleanup failed. Trust a readable
    // receipt for this exact attempt; otherwise retain it for recovery.
    try {
      const saved = checked(readManualEntry(paths, key).record, key, paths);
      if (supersededSubmitted(saved)) {
        deleteReceipt(record.attempt_id, receipt);
        return { record: project(paths, saved), durable: true };
      }
      if (receiptMatches(receipt, saved)) {
        deleteReceipt(record.attempt_id, receipt);
        return { record: project(paths, saved), durable: true };
      }
    } catch {}
    scheduleReceiptDrain();
    return { record: observed, durable: false };
  }
}

function claimNotice(record, attempts) {
  return beginAttempt(Object.assign(record, { notice_status: 'pending', notice_attempted: true,
    notice_retryable: false, notice_error: undefined, notice_reason: undefined }), attempts);
}

async function submitNotice(provider, recipientId, messageId, messageText, context, identity, paths, key, claim, errorBeforeWrite) {
  let failureOutcome, error;
  const unverifiedOwnerHost = (context.platform ?? process.platform) === 'darwin';
  try {
    if (errorBeforeWrite) throw errorBeforeWrite;
    setCallPhase(context.signal, 'dispatch');
    beforeWrite(context.signal);
    // The operator's SSH destination and the per-call thread ID do not prove the caller's host.
    if (unverifiedOwnerHost) {
      const configured = (context.env || process.env).MULTI_AGENT_BRIDGE_SSH_HOST;
      throw failure('No owner copy was sent. The panel cannot verify which host owns this Codex chat on macOS.',
        configured ? 'route_unverified' : 'setup_incomplete');
    }
    await sendToCodex({ pipePath: identity.pipePath, contextThreadId: identity.threadId, threadId: identity.threadId,
      message: noticeText(provider, recipientId, messageId, messageText), signal: context.signal });
  } catch (cause) {
    error = cause;
    failureOutcome = errorOutcome(storageError(cause) ? stateFailure() : cause);
  }
  setCallPhase(context.signal, 'settle');
  const { record, durable } = await settle(paths, key, claim, {
    notice_status: failureOutcome ? failureOutcome.delivered === false ? 'failed' : 'uncertain' : 'submitted',
    notice_retryable: !unverifiedOwnerHost && failureOutcome?.delivered === false,
    notice_reason: failureOutcome?.reason, notice_error: error ? errorText(error) : undefined,
  }, context.signal);
  if (durable) return { record };
  // Keep the known submission distinct from the durable, already-claimed slot.
  // Until the receipt sticks, a rejected notice cannot authorize a retry.
  return { record: { ...record, notice_retryable: false,
    notice_error: `${stateAdvice} The owner notice result could not be recorded; inspect the owning Codex conversation before retrying.` },
  notice: failureOutcome ? { ...failureOutcome, retry: 'inspect' } : outcome('settlement_failed') };
}

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

function owningCodexContext(context) {
  const env = context.env || process.env;
  const platform = context.platform ?? process.platform;
  const claudeSocket = readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform);
  if (claudeSocket) throw new Error('Manual sending is available only from the owning Codex Desktop task.');
  const codexPipePath = readEnvLast(env, 'CODEX_APP_TOOLS_PIPE_PATH', platform);
  const identity = codexIdentity(context.metadata || {}, { ...env, CODEX_APP_TOOLS_PIPE_PATH: codexPipePath });
  const stateDir = context.stateDir || defaultStateDir({ env, platform });
  return { identity, stateDir };
}

const missingNotice = 'The original manual notice record is missing. Inspect the current Codex chat; no notice was repeated.';

function validatePrimary(message, fingerprint, text) {
  if (message && (message.fingerprint !== fingerprint || message.message !== text)) {
    throw failure('This manual message_id already belongs to another recipient or message text.', 'id_conflict', { record: message });
  }
  if (message && message.manual !== true) {
    throw failure(`This message_id was already used by an automatic send (status: ${message.status}). Check that delivery with list_deliveries before sending again; use a new message_id only for a deliberately new message.`,
      'id_conflict', { record: message });
  }
  return message;
}

function newRecord(paths, recipientId, messageId, fingerprint, text, message) {
  const now = Date.now();
  return {
    ...(paths.app !== DEFAULT_PANEL_APP ? { app: paths.app } : {}),
    message_id: messageId, session_id: recipientId, fingerprint, message: text, manual: true,
    send_status: message?.status ?? 'sending', notice_status: message ? 'uncertain' : 'pending',
    notice_attempted: Boolean(message), notice_retryable: false,
    sender_pid: Number.isSafeInteger(message?.senderPid) && message.senderPid > 0 ? message.senderPid : process.pid,
    createdAt: now, updatedAt: now, ...(message ? { notice_error: missingNotice } : {}),
  };
}

function noOverflowNotice(record) {
  record.overflow = true;
  if (record.notice_status !== 'pending') return;
  // 1.0.x can only see notice claims in state.json. It could have read the
  // primary ledger before our reservation and still acquire that shadow later.
  // The shared primary prevents a repeat peer write, but cannot fence its notice.
  const isDefault = !record.app || record.app === DEFAULT_PANEL_APP;
  Object.assign(record, { notice_status: 'failed', notice_reason: 'state_unavailable',
    notice_error: isDefault
      ? 'The owner notice was not posted: the compatible manual ledger is full. Check the owning Codex conversation; do not resend the Claude message.'
      : 'The owner notice was not posted: the manual ledger is full. Check the owning Codex conversation; do not resend the message.' });
}

function reconcile(paths, record, message, attempts, retryFailed) {
  record = recoverReceipt(paths, record);
  // A retry owns the manual slot before it replaces the previous primary failure.
  // A second caller must not reclaim that live slot or publish the old failure over it.
  if (record.send_status === 'sending' && message?.status === 'failed' && !interrupted(record)) return record;
  if (message?.status === 'submitted' && record.send_status !== 'submitted') {
    Object.assign(record, { send_status: 'submitted', send_reason: undefined, send_retry: undefined, error: undefined });
  }
  if (!record.notice_attempted && message?.status === 'failed' && REASONS[message.reason]?.delivered === false) {
    Object.assign(record, { send_status: 'failed', send_reason: message.reason, ...(message.retry === 'new_id' ? { send_retry: 'new_id' } : {}) });
  }
  const unwritten = !message || (message.status === 'failed' && REASONS[message.reason]?.delivered === false);
  const beforePrimary = !message && !record.notice_attempted && record.send_status === 'sending' && record.writer_id;
  // Only an exact known rejection can re-arm a failed attempt. A stopped new
  // writer can also leave a reservation before the primary ledger ever reserved
  // the ID. Old shadow-only reservations have no such protocol marker.
  if (retryFailed && !record.notice_attempted && unwritten && (
    (record.send_status === 'failed' && isRetryableFailedOutcome(record.send_reason, record.send_retry)) ||
    (beforePrimary && interrupted(record)))) {
    checkManualReceiptCapacity();
    return beginAttempt(Object.assign(record, { send_status: 'sending', error: undefined, send_reason: undefined, send_retry: undefined }), attempts);
  }
  // Keep the pre-primary claim intact on replay. Only its public projection is uncertain.
  if (record.send_status === 'sending' && !beforePrimary) {
    if (message && ['failed', 'uncertain'].includes(message.status)) record.send_status = message.status;
    else if (interrupted(record)) record.send_status = 'uncertain';
  }
  markInterruptedNotice(record);
  return record;
}

/** The caller supplies only recipient, text and ID. Owner identity comes from verified runtime metadata. */
export async function manualSend(args, context = {}) {
  const call = ensureCall(context.signal);
  const attempts = new Set();
  try { return await doManualSend(args, { ...context, signal: call.signal }, attempts); }
  finally { for (const token of attempts) active.delete(token); call.dispose(); }
}

async function doManualSend(args, context, attempts) {
  const { signal } = context;
  throwIfStopped(signal);
  if (!object(args) || Object.keys(args).some(key => !['session_id', 'target_id', 'app', 'message', 'message_id', 'retry_failed'].includes(key))) {
    throw new Error('Manual send accepts only session_id, target_id, app, message, message_id and retry_failed.');
  }
  const { provider, recipientId } = resolveManualTarget(args);
  requiredText(args.message, 'Message', 65536);
  if (!args.message.isWellFormed()) throw failure('Message text must be valid Unicode. Correct it before sending.', 'invalid_argument');
  if (!safeId(args.message_id)) throw new Error('Manual send requires a stable, valid message_id.');
  const { identity, stateDir } = owningCodexContext(context);
  const paths = ledgerPaths(stateDir, identity.threadId, provider);
  const route = routeFor(identity.threadId, provider.id, recipientId);
  const fingerprint = fingerprintFor(provider.direction, route, args.message);
  const key = manualRecordKey(provider.id, recipientId, args.message_id);
  let message, record, recovered, retainedPrimary, primaryReadOk = false;
  const readPrimary = async () => {
    primaryReadOk = false;
    const resolved = await originalMessage(stateDir, route, args.message_id, signal, original => { message = validatePrimary(original, fingerprint, args.message); });
    primaryReadOk = true;
    return resolved;
  };
  setCallPhase(signal, 'reserve');
  try {
    record = await updateManualEntry(paths, key, async entry => {
      message = await readPrimary();
      const saved = checked(entry, key, paths);
      if (!saved) {
        if (args.retry_failed === true && !message) throw failure('No original manual send was found to retry.', 'invalid_argument');
        if (!message) checkManualReceiptCapacity();
        const draft = newRecord(paths, recipientId, args.message_id, fingerprint, args.message, message);
        return message ? draft : beginAttempt(draft, attempts);
      }
      if (saved.fingerprint !== fingerprint) throw failure('This manual message_id already belongs to another message text.', 'id_conflict');
      if (pendingReceipt(paths, saved)) recovered = saved.attempt_id;
      const next = reconcile(paths, saved, message, attempts, args.retry_failed === true);
      if (attempts.has(next.attempt_id)) next.message = args.message;
      return next;
    }, { signal, onOverflow: noOverflowNotice });
    if (recovered) receipts.delete(recovered);
  } catch (error) {
    throwIfStopped(signal);
    if (error?.code === 'BRIDGE_DEADLINE' || isCancelledError(error)) throw error;
    if (error.reason === 'id_conflict' || error.manualCapacity) throw error;
    if (error.outcome) {
      if (!message || error.outcome.reason !== 'settlement_failed' || error.outcome.delivered !== true) throw error;
      retainedPrimary = error.outcome;
    }
    // A read-only replay can still answer a known result even if acquiring a
    // write lock or repairing the shadow was impossible. This branch never sends.
    // A validated primary row whose positive receipt is still unsaved stays unsettled (R3S02).
    if (!primaryReadOk && !retainedPrimary) {
      try {
        message = await readPrimary();
      } catch (readError) {
        throwIfStopped(signal);
        if (readError?.code === 'BRIDGE_DEADLINE' || isCancelledError(readError)) throw readError;
        if (readError.reason === 'id_conflict') throw readError;
        if (readError.outcome) {
          if (!message || readError.outcome.reason !== 'settlement_failed' || readError.outcome.delivered !== true) throw readError;
          retainedPrimary ??= readError.outcome;
        }
      }
    }
    let snapshot, visible, unsettled;
    try {
      const read = readManualEntry(paths, key);
      snapshot = checked(read.record, key, paths);
      if (snapshot && snapshot.fingerprint !== fingerprint) throw failure('This manual message_id already belongs to another message text.', 'id_conflict');
      if (snapshot) {
        visible = project(paths, snapshot, checked(read.legacy, key, paths));
        const patch = pendingReceipt(paths, snapshot)?.patch;
        if (patch && Object.entries(patch).some(([field, value]) => field !== 'updatedAt' && snapshot[field] !== value)) unsettled = patch;
      }
    } catch (readError) { if (readError.reason === 'id_conflict') throw readError; }
    if (message?.status === 'submitted' || retainedPrimary) {
      visible ??= newRecord(paths, recipientId, args.message_id, fingerprint, args.message, message);
      visible.send_status = 'submitted';
    }
    const recoveredSnapshot = snapshot ? recoverReceipt(paths, snapshot) : undefined;
    const liveShadow = Boolean(recoveredSnapshot?.send_status === 'sending' && !interrupted(recoveredSnapshot));
    if (visible && !liveShadow && !visible.notice_attempted && visible.send_status !== 'submitted' &&
        primaryReadOk && message?.status === 'failed' && REASONS[message.reason]?.delivered === false) {
      Object.assign(visible, {
        send_status: 'failed',
        send_reason: message.reason,
        send_retry: message.retry === 'new_id' ? 'new_id' : undefined,
      });
    }
    if (visible && visible.send_status === 'sending' && primaryReadOk && message?.status === 'uncertain') {
      visible.send_status = 'uncertain';
    }
    const prePrimaryInterrupted = Boolean(
      primaryReadOk &&
      !message &&
      !recoveredSnapshot?.notice_attempted &&
      recoveredSnapshot?.send_status === 'sending' &&
      recoveredSnapshot?.writer_id &&
      interrupted(recoveredSnapshot),
    );
    const retryableVisible = (
      visible?.send_status === 'failed' &&
      !visible.notice_attempted &&
      isRetryableFailedOutcome(visible.send_reason, visible.send_retry)
    ) || prePrimaryInterrupted;
    const canReplay = primaryReadOk || Boolean(retainedPrimary) || visible?.send_status === 'submitted';
    if (visible && canReplay && (visible.send_status !== 'sending' || !attempts.has(visible.attempt_id)) &&
        !(args.retry_failed === true && retryableVisible)) {
      const primary = retainedPrimary ?? (unsettled?.send_status === 'submitted' && message?.status !== 'submitted'
        ? outcome('settlement_failed') : undefined);
      let notice;
      if (unsettled?.notice_status === 'submitted') notice = outcome('settlement_failed');
      else if (visible.send_status === 'submitted' && visible.notice_status === 'pending' && !visible.notice_attempted) {
        notice = errorOutcome(storageError(error) ? stateFailure() : error);
      }
      return resultFor(args, route, visible, message, undefined, { primary, notice });
    }
    throw storageError(error) ? stateFailure() : error;
  }
  let fresh = attempts.has(record.attempt_id);
  let submittedDelivery, primaryReceipt;
  if (fresh) {
    let sendError, primary;
    try {
      setCallPhase(signal, 'dispatch');
      beforeWrite(signal);
      const sendArgs = {
        app: provider.id,
        target_id: recipientId,
        message: args.message,
        message_id: args.message_id,
        include_message: false,
        retry_failed: message ? args.retry_failed === true : false,
      };
      const sent = await executeBridgeTool('send', sendArgs, { ...context, stateDir, manual: true });
      submittedDelivery = sent.delivery;
      if (submittedDelivery?.status !== 'submitted') throw Object.assign(new Error('Manual bridge send returned an unsupported outcome.'), { deliveryUnknown: true });
      primary = sent.outcome ?? outcome('submitted');
      if (primary.reason === 'already_submitted') fresh = false;
    } catch (error) {
      sendError = error;
      const reported = errorOutcome(error);
      primary = storageError(error) && reported.reason === 'internal_error' && !reported.record
        ? errorOutcome(stateFailure()) : reported;
    }
    if (primary.reason === 'settlement_failed') primaryReceipt = primary;
    const send_status = primary.delivered === true ? 'submitted' : primary.delivered === false ? 'failed' : 'uncertain';
    setCallPhase(signal, 'settle');
    const saved = await settle(paths, key, record, { send_status,
      send_reason: send_status === 'failed' ? primary.reason : undefined,
      send_retry: send_status === 'failed' && primary.retry === 'new_id' ? 'new_id' : undefined,
      error: send_status === 'submitted' ? undefined : errorText(sendError) }, signal);
    record = saved.record;
    if (send_status !== 'submitted') return resultFor(args, route, record, message, undefined, { fresh, primary: send_status === 'failed' && !primary.record ? undefined : primary });
    if (!saved.durable) return resultFor(args, route, record, message, submittedDelivery, { fresh,
      primary: outcome('settlement_failed', { record: primary.record }), notice: noticeOutcome(record) ?? outcome('state_unavailable') });
  }
  if (!fresh && !message && record.send_status === 'sending') record = project(paths, record);
  if (record.overflow) {
    try {
      const { legacy } = readManualEntry(paths, key);
      record = project(paths, record, checked(legacy, key, paths));
    } catch { /* The bounded overflow receipt is independent of the legacy notice metadata. */ }
  }
  if (record.send_status !== 'submitted' || record.notice_status !== 'pending' || record.notice_attempted) {
    return resultFor(args, route, record, message, submittedDelivery, { fresh, primary: primaryReceipt });
  }
  const isUnclaimedRetryable = rec =>
    (context.platform ?? process.platform) !== 'darwin' &&
    !rec.overflow &&
    rec.send_status === 'submitted' &&
    rec.notice_status === 'pending' &&
    !rec.notice_attempted;
  let claim, previous;
  setCallPhase(signal, 'reserve');
  try {
    record = await updateManualEntry(paths, key, entry => {
      const saved = checked(entry, key, paths);
      if (!saved || saved.fingerprint !== fingerprint || saved.send_status !== 'submitted') throw stateFailure();
      if (saved.overflow || saved.notice_status !== 'pending' || saved.notice_attempted) return saved;
      checkManualReceiptCapacity();
      previous = { ...saved };
      claim = claimNotice(saved, attempts);
      return claim;
    }, { signal, create: false });
  } catch (error) {
    if (!claim) {
      return resultFor(args, route, { ...record, notice_retryable: isUnclaimedRetryable(record) }, message, submittedDelivery, {
        fresh,
        primary: primaryReceipt,
        notice: errorOutcome(storageError(error) ? stateFailure() : error),
      });
    }
    // The callback prepares a claim; only the rename publishes it. Re-read disk to verify
    // whether the claim was never published before deciding whether to settle it.
    try {
      const read = readManualEntry(paths, key);
      const saved = checked(read.record, key, paths);
      if (saved && saved.attempt_id === previous.attempt_id && saved.fingerprint === previous.fingerprint) {
        const visible = project(paths, saved, checked(read.legacy, key, paths));
        return resultFor(args, route, { ...visible, notice_retryable: isUnclaimedRetryable(visible) }, message, submittedDelivery, {
          fresh,
          primary: primaryReceipt,
          notice: errorOutcome(storageError(error) ? stateFailure() : error),
        });
      }
    } catch { /* cannot prove the claim was never published */ }
    const settled = await submitNotice(provider, recipientId, args.message_id, args.message, context, identity, paths, key, claim, error);
    return resultFor(args, route, settled.record, message, submittedDelivery, { fresh, primary: primaryReceipt, notice: settled.notice });
  }
  if (!claim) return resultFor(args, route, record, message, submittedDelivery, { fresh, primary: primaryReceipt });
  const settled = await submitNotice(provider, recipientId, args.message_id, args.message, context, identity, paths, key, claim);
  return resultFor(args, route, settled.record, message, submittedDelivery, { fresh, primary: primaryReceipt, notice: settled.notice });
}

/** Explicit retry must claim the same durable notice slot. It cannot send another peer message. */
export async function retryManualNotice(args, context = {}) {
  const call = ensureCall(context.signal);
  const attempts = new Set();
  try { return await doRetryManualNotice(args, { ...context, signal: call.signal }, attempts); }
  finally { for (const token of attempts) active.delete(token); call.dispose(); }
}

async function doRetryManualNotice(args, context, attempts) {
  const { signal } = context;
  throwIfStopped(signal);
  if (!object(args) || Object.keys(args).some(key => !['session_id', 'target_id', 'app', 'message_id'].includes(key))) {
    throw new Error('Notice retry accepts only session_id, target_id, app and message_id.');
  }
  const { provider, recipientId } = resolveManualTarget(args);
  if (!safeId(args.message_id)) throw new Error('Notice retry requires the original valid message_id.');
  const { identity, stateDir } = owningCodexContext(context);
  const route = routeFor(identity.threadId, provider.id, recipientId);
  // The copy is independent of the primary receipt. A validated primary row whose positive receipt is
  // still unsaved keeps that verdict; the durable copy claim alone decides this retry (R3S03).
  let message, primary;
  setCallPhase(signal, 'lookup');
  try { message = await originalMessage(stateDir, route, args.message_id, signal, original => { message = original; }); }
  catch (error) {
    if (!message || error.outcome?.reason !== 'settlement_failed' || error.outcome.delivered !== true) throw error;
    primary = error.outcome;
  }
  const paths = ledgerPaths(stateDir, identity.threadId, provider);
  const key = manualRecordKey(provider.id, recipientId, args.message_id);
  const confirmed = 'Only a confirmed submitted manual message from this Codex task can retry its owner notice.';
  const confirmedText = record => {
    if (record?.send_status !== 'submitted') return;
    const text = record.message ?? message?.message;
    if (message && (message.manual !== true || message.fingerprint !== record.fingerprint || message.message !== text)) return;
    if (manualMessageMatches(paths, record, text)) return text;
  };
  const open = record => unclaimedNotice(record) || (!record.overflow && record.notice_status === 'failed' && record.notice_retryable === true);
  let claim, originalArgs, claimError, previous, recovered, examined = false;
  setCallPhase(signal, 'reserve');
  try {
    await updateManualEntry(paths, key, entry => {
      examined = true;
      recovered = undefined;
      const saved = checked(entry, key, paths);
      if (!saved) throw new Error(confirmed);
      const pending = pendingReceipt(paths, saved);
      const record = pending ? recoverReceipt(paths, saved) : saved;
      const text = confirmedText(record);
      if (text === undefined) throw new Error(confirmed);
      if (!open(record)) {
        throw failure('This owner notice is not safely retryable. Inspect the current Codex chat before taking another action.', 'prior_uncertain', { outcome: outcome('prior_uncertain') });
      }
      checkManualReceiptCapacity();
      if (pending) recovered = saved.attempt_id;
      previous = { ...record };
      originalArgs = { ...args, session_id: recipientId, message: text };
      claim = claimNotice(record, attempts);
      return claim;
    }, { signal, create: false });
    if (recovered) receipts.delete(recovered);
  } catch (error) {
    if (!claim) {
      if (error.code === 'ENOENT') throw new Error(confirmed);
      const refused = storageError(error) ? stateFailure() : error;
      // Blocked before the copy slot was read: the slot and the primary verdict are unchanged.
      if (!examined && !signal?.aborted && refused.code !== 'BRIDGE_DEADLINE' && errorOutcome(refused).delivered === false) {
        let saved;
        try { saved = checked(readManualEntry(paths, key).record, key, paths); } catch { /* cannot prove the slot is open */ }
        const visible = saved ? project(paths, saved) : undefined;
        const text = confirmedText(visible);
        if (text !== undefined && open(visible)) {
          return resultFor({ ...args, session_id: recipientId, message: text }, route, { ...visible, notice_retryable: true }, message, undefined, { primary, notice: errorOutcome(refused) });
        }
      }
      throw refused;
    }
    // The callback prepares a claim; only the rename publishes it. Never dispatch
    // on a failed publication, and only advertise a retry we can still prove safe.
    try {
      const saved = checked(readManualEntry(paths, key).record, key, paths);
      const visible = saved ? project(paths, saved) : undefined;
      if (visible && visible.attempt_id === previous.attempt_id && visible.fingerprint === previous.fingerprint) {
        if (open(visible)) {
          return resultFor(originalArgs, route, { ...visible, notice_retryable: true }, message, undefined,
            { primary, notice: errorOutcome(storageError(error) ? stateFailure() : error) });
        }
        if (open(recoverReceipt(paths, saved))) {
          return resultFor(originalArgs, route, { ...visible, notice_retryable: false }, message, undefined,
            { primary, notice: errorOutcome(storageError(error) ? stateFailure() : error) });
        }
      }
    } catch { /* cannot prove the old claim is still available */ }
    claimError = error;
  }
  const settled = await submitNotice(provider, recipientId, originalArgs.message_id, originalArgs.message, context, identity, paths, key, claim, claimError);
  return resultFor(originalArgs, route, settled.record, message, undefined, { primary, notice: settled.notice });
}

/** For tests of deferred manual receipt cleanup, draining, and capacity only. */
export const testing = { receipts, flushReceipt, scheduleReceiptDrain, MAX_DEFERRED_RECEIPTS };
