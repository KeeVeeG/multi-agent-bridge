import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { defaultStateDir, interruptedSend } from './store.mjs';
import { readHistoryLedger } from './history-ledger-reader.mjs';
import { failure, REASONS } from './outcome.mjs';
import { createManualCatalogBudget, manualMessageMatches, readManualCatalog, readManualPage } from './manual-service.mjs';
import { DEFAULT_PANEL_APP, getPeerProvider, PEER_PROVIDER_IDS, providerByLedgerThread } from './providers/index.mjs';
import { isCancelledError, remainingMs, throwIfAborted, throwIfStopped } from './call-time.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const MiB = 1024 * 1024;
// The scan ceiling bounds cold I/O/CPU, not the size of a read buffer. The
// decoded projection has its own independent admission and retention bounds.
const MAX_LEDGER_SCAN_BYTES = 512 * MiB;
const MAX_VIEW_WEIGHT = 144 * MiB;
const MAX_CACHED_VIEW_WEIGHT = 2 * MAX_VIEW_WEIGHT;
const MAX_CATALOG_READ_BYTES = 96 * MiB;
const MAX_PAGE_READ_BYTES = 2 * MAX_LEDGER_SCAN_BYTES + 32 * MiB;
const MAX_LEDGERS = 1024;
const MAX_PAGE_BYTES = MiB;
const statuses = new Set(['sending', 'submitted', 'failed', 'uncertain']);
const noticeStatuses = new Set(['pending', 'submitted', 'failed', 'uncertain']);
const keyPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stateError = code => Object.assign(new Error(code), { code });
const omitted = {
  ROOT_CHANGED: 'The shared bridge state directory changed during the scan. Refresh its location, then retry.',
  ROOT_UNAVAILABLE: 'The shared bridge state directory could not be verified. Check that it is readable, then retry.',
  ROOT_MISSING: 'The shared bridge state directory is missing, so earlier messages could not be read. Check that it is available, then retry.',
  LEDGER_CHANGED: 'A delivery ledger changed during the read. Refresh to try again.',
  LEDGER_UNAVAILABLE: 'Some delivery ledgers could not be read. Check access to the shared bridge state, then retry.',
  STATE_INVALID: 'Some delivery ledgers are unsafe, damaged, or use an unsupported format. Run bridge doctor and check the shared state before retrying.',
  LEDGER_TOO_LARGE: 'Some delivery ledgers exceed safe history read limits. Their histories were not checked; keep the original data when asking for help.',
  SCAN_LIMIT: 'Some delivery ledgers were not checked within this scan limit. Refresh the catalog to continue discovery.',
  ROUTING_METADATA: 'Some delivery records lack exact routing metadata and cannot be assigned to this conversation.',
  RECORD_INVALID: 'Some invalid or duplicate bridge delivery records were skipped. Check the shared state if expected records are missing.',
};

const manualWarning = 'Manual delivery notice metadata could not be read. Refresh to retry, or check access to the shared bridge state.';
export const historyWarnings = Object.freeze([...Object.values(omitted), manualWarning]);

// Derived views only. Cache by guarded file identity, not by a TTL or just mtime/size.
// Cold and invalidated views always fall back to the public, old-writer-compatible ledger.
const views = new Map();
let viewWeight = 0;
const catalogPositions = new Map();
function rememberView(key, entry) {
  viewWeight -= views.get(key)?.weight ?? 0;
  views.delete(key);
  views.set(key, entry);
  viewWeight += entry.weight;
  while (viewWeight > MAX_CACHED_VIEW_WEIGHT || views.size > MAX_LEDGERS) {
    const oldest = views.keys().next().value;
    viewWeight -= views.get(oldest).weight;
    views.delete(oldest);
  }
}

export function validateHistoryOwner(ownerThreadId) {
  if (typeof ownerThreadId !== 'string' || !ownerThreadId.isWellFormed() || !ownerThreadId.trim() || Buffer.byteLength(ownerThreadId) > 512 || /[\r\n\0]/.test(ownerThreadId)) {
    throw new Error('A verified owning Codex task is required.');
  }
  return ownerThreadId;
}

export function validateClaudeHistoryId(sessionId) {
  return getPeerProvider('claude').validateHistoryId(sessionId);
}

export function validatePeerHistoryId(app, sessionId) {
  const provider = getPeerProvider(app);
  if (!provider) throw failure('Unsupported peer application.', 'invalid_argument');
  return provider.validateHistoryId(sessionId);
}

function isValidPeerId(provider, id) {
  if (typeof id !== 'string') return false;
  try { provider.validateHistoryId(id); return true; }
  catch { return false; }
}

function checkCancellation(signal) {
  if (signal?.reason?.code === 'BRIDGE_DEADLINE' || signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY' || (!signal?.aborted && remainingMs(signal) <= 0)) {
    throwIfStopped(signal);
  }
  throwIfAborted(signal, 'Bridge history request was cancelled.');
}

const samePath = (left, right) => process.platform === 'win32'
  ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
  : path.resolve(left) === path.resolve(right);
const sameNode = (left, right) => left.dev === right.dev && left.ino === right.ino;
const sameVersion = (left, right) => sameNode(left, right) && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
const removed = error => ['ENOENT', 'ENOTDIR'].includes(error.code);

async function directorySnapshot(directory) {
  const before = await fs.lstat(directory, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) throw stateError('STATE_INVALID');
  try {
    const realPath = await fs.realpath(directory);
    const after = await fs.lstat(directory, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || !sameNode(before, after)) throw stateError('DIRECTORY_CHANGED');
    return { path: directory, realPath, dev: after.dev, ino: after.ino };
  } catch (error) {
    if (removed(error)) throw stateError('DIRECTORY_CHANGED');
    throw error;
  }
}

async function assertDirectory(snapshot, isRoot = false) {
  const changed = isRoot ? 'ROOT_CHANGED' : 'LEDGER_CHANGED';
  const matches = stat => stat.isDirectory() && !stat.isSymbolicLink() && sameNode(stat, snapshot);
  try {
    if (!matches(await fs.lstat(snapshot.path, { bigint: true })) ||
        !samePath(await fs.realpath(snapshot.path), snapshot.realPath) ||
        !matches(await fs.lstat(snapshot.path, { bigint: true }))) throw stateError(changed);
  } catch (error) {
    if (error.code === changed || removed(error)) throw stateError(changed);
    throw stateError(isRoot ? 'ROOT_UNAVAILABLE' : 'LEDGER_UNAVAILABLE');
  }
}

async function assertLedgerDirectories(root, directory) {
  await assertDirectory(root, true);
  await assertDirectory(directory);
  await assertDirectory(root, true);
}

const sortKey = record => `${record.direction}:${record.id}`;
const compareKeys = (left, right) => left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
const order = r => Number.isSafeInteger(r.orderAt) && r.orderAt >= 0 ? r.orderAt : r.createdAt;
const civil = record => record.createdAt;
const by = clock => (left, right) => clock(left) - clock(right) || compareKeys(sortKey(left), sortKey(right));
const invalidCursor = () => failure('Invalid conversation cursor. Restart without cursor, then use the returned cursor.', 'invalid_argument');

// Detach retained metadata from its parsed row, whose other fields may be large.
const detached = text => Buffer.from(text, 'utf16le').toString('utf16le');
const integer = value => Number.isSafeInteger(value) ? value : undefined;
const routeHash = ({ from, to }) => hash(JSON.stringify({ from: { kind: from.kind, id: from.id }, to: { kind: to.kind, id: to.id } }));

function buildView(ledgerKey, owner, full, ownerLedger) {
  const outgoing = new Map();
  const incoming = new Map();
  const warnings = new Set();
  const damagedRoutes = new Set();
  // An invalid row holds the interval of the route named by its key and, when its key is damaged
  // too, of the well-formed local route its body names in this sender's ledger (ST02, R3D02).
  // Neither makes the row a receipt or publishes it.
  const damaged = (key, route) => {
    warnings.add('RECORD_INVALID');
    const prefix = typeof key === 'string' && /^route:([a-f0-9]{64}):/.exec(key)?.[1];
    if (!full) return;
    for (const value of [prefix, route && routeHash(route)]) if (value && !damagedRoutes.has(value)) { charge(192); damagedRoutes.add(value); }
  };
  let incomingApp;
  let incomingOwner;
  let weight = 1024;
  const charge = bytes => {
    weight += bytes;
    if (weight > MAX_VIEW_WEIGHT) throw stateError('LEDGER_TOO_LARGE');
  };

  function visit(key, record, threadId) {
    const parsedThread = threadId !== undefined ? providerByLedgerThread(threadId) : null;
    const validThreadPeer = Boolean(parsedThread && isValidPeerId(parsedThread.provider, parsedThread.peerId));
    if (threadId !== undefined && !ownerLedger && !validThreadPeer) return;
    if (!object(record)) { damaged(key); return; }
    if (!object(record.route) || !object(record.route.from) || !object(record.route.to)) {
      warnings.add('ROUTING_METADATA'); if (key.startsWith('route:')) damaged(key); return;
    }
    const { from, to } = record.route;
    // Same-UUID remote deliveries and apparent routes stamped by a different ledger owner are not local history.
    if (Object.hasOwn(from, 'host_id') || Object.hasOwn(to, 'host_id')) {
      // Real SSH rows use a host-specific key. A local key with a hosted body
      // is damaged and must hold the local paging interval.
      if (key.startsWith('route:' + routeHash(record.route) + ':')) damaged(key);
      return;
    }
    const toPeer = ownerLedger && from.kind === 'codex' && from.id === owner ? getPeerProvider(to.kind) : null;
    const isOutgoing = Boolean(toPeer && record.direction === toPeer.direction);
    let peerProvider = null;
    let peerId = '';
    if (!ownerLedger) {
      if (threadId !== undefined) {
        peerProvider = parsedThread.provider;
        peerId = parsedThread.peerId;
      } else {
        // JSON member order is not significant. Check the ledger key provisionally
        // when messages precede the header, then verify the exact owner at finish.
        const fromPeer = getPeerProvider(from.kind);
        if (fromPeer && isValidPeerId(fromPeer, from.id) &&
            (incomingOwner === undefined
              ? hash(`${fromPeer.ledgerPrefix}${from.id}`) === ledgerKey
              : (fromPeer.id === incomingApp && from.id === incomingOwner))) {
          peerProvider = fromPeer;
          peerId = from.id;
        }
      }
    }
    const matchesPeerSender = Boolean(peerProvider && from.kind === peerProvider.id && from.id === peerId);
    const isIncoming = matchesPeerSender && record.direction === 'to_codex' && to.kind === 'codex';
    // Valid peer-to-peer sends (e.g. Claude <-> Antigravity) in a peer ledger belong to a
    // different conversation route and must be skipped without reporting false RECORD_INVALID warnings.
    const otherPeer = !ownerLedger && matchesPeerSender ? getPeerProvider(to.kind) : null;
    if (otherPeer && otherPeer.id !== peerProvider.id && record.direction === otherPeer.direction) {
      if (Object.keys(record.route).length !== 2 || Object.keys(from).length !== 2 || Object.keys(to).length !== 2 ||
          !isValidPeerId(otherPeer, to.id) ||
          typeof record.id !== 'string' || !idPattern.test(record.id) ||
          typeof record.message !== 'string' || Buffer.byteLength(record.message) > 65536 ||
          !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !statuses.has(record.status) ||
          key !== 'route:' + routeHash(record.route) + ':' + record.id) {
        damaged(key);
      }
      return;
    }
    if (!isOutgoing && !isIncoming) { if (full && key.startsWith('route:')) damaged(key); return; }
    if ((isOutgoing && !isValidPeerId(toPeer, to.id)) ||
        (isIncoming && (typeof to.id !== 'string' || !to.id.trim() || Buffer.byteLength(to.id) > 512 || /[\r\n\0]/.test(to.id)))) {
      damaged(key); return;
    }
    if (Object.keys(record.route).length !== 2 || Object.keys(from).length !== 2 || Object.keys(to).length !== 2 ||
        typeof record.id !== 'string' || !idPattern.test(record.id) ||
        typeof record.message !== 'string' || Buffer.byteLength(record.message) > 65536 ||
        !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !statuses.has(record.status)) {
      damaged(key, record.route); return;
    }
    if (isIncoming && incomingOwner === undefined) {
      incomingApp = peerProvider.id;
      incomingOwner = detached(from.id);
    }
    const pairs = isOutgoing ? outgoing : incoming;
    const mapKey = isOutgoing ? `${toPeer.id}\0${to.id}` : to.id;
    let pair = pairs.get(mapKey);
    const prefix = pair?.prefix ?? 'route:' + routeHash(record.route) + ':';
    if (key !== prefix + record.id) { damaged(key, record.route); return; }
    if (!pair) {
      charge(640 + 2 * mapKey.length);
      pairs.set(detached(mapKey), pair = {
        ...(isOutgoing ? { app: toPeer.id, peerId: detached(to.id) } : {}),
        prefix, latest: record.createdAt, order: order(record), ...(full ? { byId: new Map() } : {}),
      });
    }
    if (pair.byId) {
      const { id, status, message, createdAt, fingerprint } = record;
      if (pair.byId.has(id)) { damaged(key); return; }
      // One compact retained copy of the body; decode only messages returned on a page.
      const encoding = message.isWellFormed() ? 'utf8' : 'utf16le';
      charge(512 + 2 * id.length + Buffer.byteLength(message, encoding));
      const body = Buffer.from(message, encoding);
      const rowId = detached(id);
      pair.byId.set(rowId, { id: rowId, direction: isOutgoing ? toPeer.direction : 'to_codex', createdAt, status,
        orderAt: integer(record.orderAt), senderPid: integer(record.senderPid), startedTick: integer(record.startedTick),
        manual: record.manual === true, fingerprint: typeof fingerprint === 'string' && keyPattern.test(fingerprint) ? detached(fingerprint) : undefined,
        get message() { return body.toString(encoding); } });
    }
    if (order(record) >= pair.order) { pair.latest = record.createdAt; pair.order = order(record); }
  }

  function finish(state) {
    if (state.schemaVersion !== 1 || state.key !== ledgerKey || typeof state.threadId !== 'string' ||
        hash(state.threadId) !== ledgerKey || typeof state.cwd !== 'string' ||
        (ownerLedger && state.threadId !== owner)) throw stateError('STATE_INVALID');
    const parsed = providerByLedgerThread(state.threadId);
    const validPeer = Boolean(parsed && isValidPeerId(parsed.provider, parsed.peerId));
    const peerApp = validPeer ? parsed.provider.id : '';
    const peerId = validPeer ? parsed.peerId : '';
    if (!validPeer || incomingApp !== peerApp || incomingOwner !== peerId) incoming.clear();
    if (!ownerLedger && !validPeer) warnings.clear();
    if (full) for (const pairs of [outgoing, incoming]) {
      for (const pair of pairs.values()) pair.records = [...pair.byId.values()].sort(by(civil));
    }
    return { view: { peerApp, peerId, outgoing, incoming, warnings, damagedRoutes }, weight };
  }

  return { visit, finish };
}

async function safeLedger(root, key, budget, owner, full, signal) {
  const selected = path.join(root.path, key);
  let directory;
  try { directory = await directorySnapshot(selected); }
  catch (error) {
    await assertDirectory(root, true);
    if (error.code === 'ENOENT') return null;
    if (error.code === 'DIRECTORY_CHANGED') throw stateError('LEDGER_CHANGED');
    throw error;
  }
  if (!samePath(directory.realPath, path.join(root.realPath, key))) throw stateError('STATE_INVALID');
  const file = path.join(selected, 'state.json');
  // Include the exact owner for outgoing views, even for legacy hash aliases.
  const ownerLedger = key === hash(owner);
  const cacheKey = JSON.stringify([file, ownerLedger ? owner : null]);
  await assertLedgerDirectories(root, directory);
  for (let attempt = 0; attempt < 3; attempt++) {
    checkCancellation(signal);
    let before;
    try { before = await fs.lstat(file, { bigint: true }); }
    catch (error) {
      await assertLedgerDirectories(root, directory);
      if (error.code === 'ENOENT' && attempt === 0) return null;
      if (!removed(error)) throw error;
      continue;
    }
    try {
      if (!before.isFile() || before.isSymbolicLink()) throw stateError('STATE_INVALID');
      if (!samePath(await fs.realpath(file), path.join(directory.realPath, 'state.json'))) throw stateError('STATE_INVALID');
      const cached = views.get(cacheKey);
      if (cached && (cached.full || !full) && sameNode(directory, cached.directory) && sameVersion(before, cached.version)) {
        await assertLedgerDirectories(root, directory);
        const after = await fs.lstat(file, { bigint: true });
        if (!after.isFile() || after.isSymbolicLink() || !sameVersion(before, after)) continue;
        rememberView(cacheKey, cached);
        return cached.view;
      }
      if (before.size > MAX_LEDGER_SCAN_BYTES) throw stateError('LEDGER_TOO_LARGE');
      const size = Number(before.size);
      // A discovery window can admit one oversized cold ledger on a fresh
      // budget, or defer it to the next refresh via the existing resume key.
      if (size > budget.remaining && !(budget.allowLarge && budget.remaining === MAX_CATALOG_READ_BYTES)) throw stateError('SCAN_LIMIT');
      const handle = await fs.open(file, 'r');
      const builder = buildView(key, owner, full, ownerLedger);
      let state, readError;
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || !sameVersion(before, opened)) continue;
        await assertLedgerDirectories(root, directory);
        budget.remaining -= size;
        try { state = await readHistoryLedger(handle, size, () => checkCancellation(signal), builder.visit); }
        catch (error) {
          if (error.code === 'LEDGER_CHANGED') continue;
          if (error.code !== 'STATE_INVALID' && error.code !== 'LEDGER_TOO_LARGE') throw error;
          readError = error;
        }
        if (!sameVersion(opened, await handle.stat({ bigint: true }))) continue;
      } finally { await handle.close(); }
      await assertLedgerDirectories(root, directory);
      const after = await fs.lstat(file, { bigint: true });
      if (!after.isFile() || after.isSymbolicLink() || !sameVersion(before, after)) continue;
      checkCancellation(signal);
      if (readError) throw readError;
      const { view, weight } = builder.finish(state);
      rememberView(cacheKey, { directory, version: after, full, view, weight });
      return view;
    } catch (error) {
      if (!removed(error)) throw error;
      await assertLedgerDirectories(root, directory);
    }
  }
  throw stateError('LEDGER_CHANGED');
}

function effectiveStatus(record) {
  return interruptedSend(record) ? 'uncertain' : record.status;
}

const isRootError = code => code === 'ROOT_CHANGED' || code === 'ROOT_UNAVAILABLE';

async function collectViews({ stateDir, ownerThreadId, app = DEFAULT_PANEL_APP, sessionId, continuation = false, signal, visit }) {
  validateHistoryOwner(ownerThreadId);
  let provider;
  if (sessionId !== undefined) {
    provider = getPeerProvider(app);
    if (!provider) throw failure('Unsupported peer application.', 'invalid_argument');
    provider.validateHistoryId(sessionId);
  }
  checkCancellation(signal);
  const warnings = new Set();
  let root;
  let incomplete = false;
  const result = () => ({ root, incomplete, warnings: [...warnings].map(code => omitted[code]) });
  try { root = await directorySnapshot(path.resolve(stateDir)); }
  catch (error) {
    // A missing root is fresh state on a first read, but unread history behind a cursor (R3D01).
    if (error.code !== 'ENOENT' || continuation) {
      incomplete = true;
      warnings.add(error.code === 'ENOENT' ? 'ROOT_MISSING' : error.code === 'DIRECTORY_CHANGED' ? 'ROOT_CHANGED' : 'ROOT_UNAVAILABLE');
    }
    return result();
  }
  const ownerKey = hash(ownerThreadId);
  const positionKey = JSON.stringify([root.path, root.dev.toString(), root.ino.toString(), ownerKey]);
  const budget = sessionId === undefined ? { remaining: MAX_CATALOG_READ_BYTES, allowLarge: true } : { remaining: MAX_PAGE_READ_BYTES };
  const ownerBudget = sessionId === undefined ? { remaining: MAX_LEDGER_SCAN_BYTES } : budget;
  try {
    let keys;
    if (sessionId !== undefined) {
      // A selected page must never enumerate unrelated state directories.
      keys = [...new Set([ownerKey, hash(`${provider.ledgerPrefix}${sessionId}`)])];
    } else {
      await assertDirectory(root, true);
      const entries = await fs.readdir(root.path, { withFileTypes: true });
      await assertDirectory(root, true);
      const others = entries.map(entry => entry.name).filter(key => key !== ownerKey && keyPattern.test(key)).sort();
      const resume = catalogPositions.get(positionKey);
      const index = resume === undefined ? 0 : others.findIndex(key => key >= resume);
      keys = index > 0 ? [ownerKey, ...others.slice(index), ...others.slice(0, index)] : [ownerKey, ...others];
    }
    let resume;
    for (const key of keys.slice(0, MAX_LEDGERS)) {
      checkCancellation(signal);
      try {
        const view = await safeLedger(root, key, key === ownerKey ? ownerBudget : budget, ownerThreadId, sessionId !== undefined, signal);
        if (!view) continue;
        for (const warning of view.warnings) warnings.add(warning);
        if (sessionId !== undefined && view.damagedRoutes.size) {
          const from = { kind: 'codex', id: ownerThreadId }, to = { kind: provider.id, id: sessionId };
          const route = key === ownerKey ? { from, to } : { from: to, to: from };
          if (view.damagedRoutes.has(hash(JSON.stringify(route)))) incomplete = true;
        }
        visit(view);
      } catch (error) {
        checkCancellation(signal);
        if (isRootError(error.code)) throw error;
        incomplete = true;
        warnings.add(Object.hasOwn(omitted, error.code) ? error.code : 'LEDGER_UNAVAILABLE');
        if (error.code === 'SCAN_LIMIT' && key !== ownerKey) resume ??= key;
      }
    }
    if (keys.length > MAX_LEDGERS) {
      incomplete = true;
      warnings.add('SCAN_LIMIT');
      // Start at the first unverified ledger, so other cold entries cannot starve it even after eviction.
      resume ??= keys[MAX_LEDGERS];
    }
    await assertDirectory(root, true);
    checkCancellation(signal);
    if (sessionId === undefined) {
      catalogPositions.delete(positionKey);
      if (resume !== undefined) catalogPositions.set(positionKey, resume);
      if (catalogPositions.size > 64) catalogPositions.delete(catalogPositions.keys().next().value);
    }
  } catch (error) {
    checkCancellation(signal);
    root = null; // Previously collected views are no longer authorized for publication.
    incomplete = true;
    warnings.add(isRootError(error.code) ? error.code : 'ROOT_UNAVAILABLE');
  }
  return result();
}

function visitPairs(view, ownerThreadId, app, sessionId, visit) {
  if (sessionId === undefined) {
    for (const pair of view.outgoing.values()) {
      const provider = getPeerProvider(pair.app);
      if (provider) visit(pair.app, pair.peerId, pair, provider.direction);
    }
  } else {
    const composite = `${app}\0${sessionId}`;
    const pair = view.outgoing.get(composite);
    const provider = getPeerProvider(app);
    if (pair && provider) visit(app, sessionId, pair, provider.direction);
  }
  const incoming = view.incoming.get(ownerThreadId);
  if (incoming && view.peerApp && view.peerId && (sessionId === undefined || (view.peerApp === app && view.peerId === sessionId))) {
    visit(view.peerApp, view.peerId, incoming, 'to_codex');
  }
}

async function manualRecords(stateDir, threadId, scan, signal, selection) {
  if (!scan.root) return [];
  try {
    await assertDirectory(scan.root, true);
    checkCancellation(signal);
    if (selection.sessionId !== undefined) {
      return await readManualPage({ stateDir, threadId, ...selection, signal });
    }
    const { records, incomplete } = await readManualCatalog({ stateDir, threadId, ...selection, signal });
    if (incomplete) {
      scan.incomplete = true;
      if (!scan.warnings.includes(omitted.SCAN_LIMIT)) scan.warnings.push(omitted.SCAN_LIMIT);
    }
    return records;
  } catch (error) {
    checkCancellation(signal);
    if (error?.code === 'BRIDGE_DEADLINE' || error?.code === 'BRIDGE_OUTPUT_BUSY' || isCancelledError(error)) {
      throw error;
    }
    if (isRootError(error.code)) {
      scan.root = null;
      scan.incomplete = true;
      scan.warnings.push(omitted[error.code]);
    } else {
      scan.incomplete = true; // Missing shadow-only texts can fall on either side of the requested cursor.
      if (!scan.warnings.includes(manualWarning)) scan.warnings.push(manualWarning);
    }
    return [];
  }
}

async function verifyPublication(scan, signal) {
  checkCancellation(signal);
  if (!scan.root) return;
  try { await assertDirectory(scan.root, true); }
  catch (error) {
    scan.root = null;
    scan.incomplete = true;
    scan.warnings.push(omitted[error.code]);
  }
  checkCancellation(signal);
}

/** One-pass body-free contact projection across all registered peer providers. */
export async function listAllBridgeContacts({ stateDir = defaultStateDir(), ownerThreadId, signal } = {}) {
  const byApp = new Map(PEER_PROVIDER_IDS.map(id => [id, { contacts: new Map(), orders: new Map() }]));
  const add = (app, peer, at, index = at) => {
    const bucket = byApp.get(app);
    if (!bucket) return;
    if (index >= (bucket.orders.get(peer) ?? 0)) { bucket.contacts.set(peer, at); bucket.orders.set(peer, index); }
  };
  const scan = await collectViews({ stateDir, ownerThreadId, signal, visit: view => {
    visitPairs(view, ownerThreadId, undefined, undefined, (app, peer, pair) => add(app, peer, pair.latest, pair.order));
  } });
  const manualBudget = createManualCatalogBudget();
  for (const peerId of PEER_PROVIDER_IDS) {
    for (const record of await manualRecords(stateDir, ownerThreadId, scan, signal, { app: peerId, includeMessage: false, budget: manualBudget })) {
      const app = record.app ?? peerId;
      const provider = getPeerProvider(app);
      if (provider && record.manual === true && record.send_status === 'submitted' && isValidPeerId(provider, record.session_id) &&
          Number.isSafeInteger(record.createdAt) && record.createdAt >= 0) add(app, record.session_id, record.createdAt);
    }
  }
  await verifyPublication(scan, signal);
  if (!scan.root) {
    for (const id of PEER_PROVIDER_IDS) byApp.set(id, { contacts: new Map(), orders: new Map() });
  }
  return { byApp, warnings: scan.warnings };
}

/** A body-free projection for one peer provider's catalog. */
export async function listBridgeContacts({ stateDir = defaultStateDir(), ownerThreadId, app = DEFAULT_PANEL_APP, signal } = {}) {
  const provider = getPeerProvider(app);
  if (!provider) throw failure('Unsupported peer application.', 'invalid_argument');
  const all = await listAllBridgeContacts({ stateDir, ownerThreadId, signal });
  const bucket = all.byApp.get(provider.id) ?? { contacts: new Map(), orders: new Map() };
  return { contacts: bucket.contacts, orders: bucket.orders, warnings: all.warnings };
}

function readCursor(cursor, ownerThreadId, provider, sessionId) {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string' || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalidCursor();
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const cursorApp = value?.app ?? DEFAULT_PANEL_APP;
    if (!object(value) || ![1, 2].includes(value.v) || cursorApp !== provider.id ||
        (value.app !== undefined && typeof value.app !== 'string') ||
        value.owner !== hash(ownerThreadId) || value.session !== hash(sessionId) ||
        !Number.isSafeInteger(value.at) || value.at < 0 ||
        (value.order !== undefined && (!Number.isSafeInteger(value.order) || value.order < 0)) ||
        typeof value.key !== 'string') throw new Error('Invalid cursor');
    const sep = value.key.indexOf(':');
    const dir = sep > 0 ? value.key.slice(0, sep) : '';
    const id = sep > 0 ? value.key.slice(sep + 1) : '';
    if ((dir !== provider.direction && dir !== 'to_codex') || !idPattern.test(id)) throw new Error('Invalid cursor');
    if (value.unread !== undefined && (!Array.isArray(value.unread) || value.unread.length > 2 ||
        value.unread.some(direction => direction !== provider.direction && direction !== 'to_codex'))) throw invalidCursor();
    if (value.shadow !== undefined && (!object(value.shadow) || typeof value.shadow.id !== 'string' ||
        !idPattern.test(value.shadow.id) || typeof value.shadow.fingerprint !== 'string' ||
        !keyPattern.test(value.shadow.fingerprint))) throw invalidCursor();
    return value;
  } catch { throw invalidCursor(); }
}

function makeCursor(record, ownerThreadId, provider, sessionId, commit, unread, shadow) {
  return Buffer.from(JSON.stringify({
    v: commit ? 2 : 1,
    ...(provider.id !== DEFAULT_PANEL_APP ? { app: provider.id } : {}),
    owner: hash(ownerThreadId),
    session: hash(sessionId),
    at: commit ? order(record) : record.createdAt,
    key: sortKey(record),
    unread,
    shadow: shadow && { id: shadow.id, fingerprint: shadow.fingerprint },
  })).toString('base64url');
}

function precedes(record, before, clock) {
  return clock(record) < before.at || (clock(record) === before.at && compareKeys(sortKey(record), before.key) < 0);
}

function seekBefore(records, before, clock) {
  if (!before) return records.length - 1;
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const record = records[mid];
    if (precedes(record, before, clock)) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export async function getBridgeConversation({ stateDir = defaultStateDir(), ownerThreadId, app = DEFAULT_PANEL_APP, sessionId, limit = 100, cursor, historyOrder, signal } = {}) {
  validateHistoryOwner(ownerThreadId);
  const provider = getPeerProvider(app);
  if (!provider) throw failure('Unsupported peer application.', 'invalid_argument');
  provider.validateHistoryId(sessionId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('Conversation limit must be between 1 and 200.');
  const before = readCursor(cursor, ownerThreadId, provider, sessionId);
  let outgoing;
  let incoming;
  const scan = await collectViews({ stateDir, ownerThreadId, app: provider.id, sessionId, continuation: before !== null, signal, visit: view => {
    visitPairs(view, ownerThreadId, provider.id, sessionId, (_app, _peer, pair, direction) => {
      if (direction === provider.direction) outgoing = pair;
      else incoming = pair;
    });
  } });
  const notices = new Map();
  const shadowRows = [];
  const unsettled = row => row.status === 'sending' || row.status === 'uncertain';
  let orphans = 0;
  for (const record of await manualRecords(stateDir, ownerThreadId, scan, signal, { app: provider.id, sessionId,
    includeMessage: row => {
      const primary = outgoing?.byId.get(row.message_id);
      return row.send_status === 'submitted' && (!primary ||
        (primary.manual && unsettled(primary) && primary.fingerprint === row.fingerprint));
    } })) {
    if (record.manual !== true || record.session_id !== sessionId) continue;
    const primary = outgoing?.byId.get(record.message_id);
    if (primary?.fingerprint === record.fingerprint) notices.set(record.message_id, record);
    else if (record.send_status === 'submitted') {
      if (!primary) {
        // Keep the position of a confirmed shadow even when its exact body failed validation.
        // The merge can still page newer rows, but must stop before crossing this gap.
        shadowRows.push({ id: record.message_id, direction: provider.direction, message: record.message,
          manual: true, fingerprint: record.fingerprint, createdAt: record.createdAt, orderAt: record.orderAt, status: 'submitted' });
        if (typeof record.message !== 'string') orphans++;
        else notices.set(record.message_id, record);
      } else orphans++;
    }
  }
  await verifyPublication(scan, signal);
  if (orphans && !scan.incomplete) {
    scan.warnings.push(`Manual sends confirmed without matching saved message text: ${orphans}. Check the ${provider.panel.shortName} conversation; do not resend to recover the text.`);
  }
  const incomplete = (messages = []) => ({ app: provider.id, session_id: sessionId, messages,
    next_cursor: cursor ?? null, has_more: before !== null, incomplete: true, warnings: scan.warnings });
  if (scan.incomplete) return incomplete();
  // An unchanged 1.0 request is civil-time ordered, in either cutover direction.
  // V2 cursors opt into commit order and carry the boundary in that order.
  const commit = before ? before.v === 2 : historyOrder === 'commit';
  const clock = commit ? order : civil, compare = by(clock);
  const sorted = pair => !pair ? [] : !commit ? pair.records : (pair.commitRecords ??= [...pair.records].sort(compare));
  const sources = [sorted(outgoing), sorted(incoming), shadowRows.sort(compare)];
  const positions = sources.map(rows => seekBefore(rows, before, clock));
  // Only require ledgers that still had older rows. A manual shadow is independent
  // of the owner ledger and cannot prove that its other records are available.
  const unread = () => [provider.direction, 'to_codex'].filter((_, i) => positions[i] >= 0);
  // A different older row cannot replace the next unread manual-only delivery.
  if (before?.shadow) {
    const { id, fingerprint } = before.shadow;
    const primary = outgoing?.byId.get(id);
    const row = primary ?? shadowRows.find(record => record.id === id);
    if (!row || row.fingerprint !== fingerprint || !precedes(row, before, clock) ||
        (primary && !manualMessageMatches({ threadId: ownerThreadId, app: provider.id, direction: provider.direction },
          { session_id: sessionId, fingerprint }, primary.message))) {
      scan.warnings.push(manualWarning);
      return incomplete();
    }
  }
  // Even legacy cursors were issued only when at least one row remained.
  if (before && (positions.every(pos => pos < 0) || before.unread?.some(direction => !unread().includes(direction)))) {
    scan.warnings.push(omitted.LEDGER_UNAVAILABLE);
    return incomplete();
  }
  const page = [];
  let oldest;
  let bytes = 0;
  while (page.length < limit) {
    let pick = -1;
    for (let i = 0; i < sources.length; i++) {
      if (positions[i] >= 0 && (pick < 0 || compare(sources[i][positions[i]], sources[pick][positions[pick]]) > 0)) pick = i;
    }
    if (pick < 0) break;
    const record = sources[pick][positions[pick]];
    const message = record.message;
    if (message === undefined) return incomplete(page.reverse());
    let notice = record.direction === provider.direction ? notices.get(record.id) : undefined;
    const needsConfirmation = unsettled(record) && notice?.send_status === 'submitted';
    const confirmed = (needsConfirmation || notice?.notice_retryable === true) &&
      notice.send_status === 'submitted' && record.manual === true &&
      (notice.message === undefined || notice.message === message) &&
      manualMessageMatches({ threadId: ownerThreadId, app: provider.id, direction: provider.direction }, notice, message);
    // The peer accepted the message before the primary writer stopped. Keep its original page position.
    const recovered = needsConfirmation && confirmed;
    if (needsConfirmation && !confirmed) notice = undefined;
    const visible = { id: record.id, direction: record.direction, message, created_at: record.createdAt,
      ...(recovered ? { status: 'submitted', primary_note: 'settlement_failed' } : { status: effectiveStatus(record) }),
      ...(record.manual === true || notice ? { manual: true } : {}) };
    if (noticeStatuses.has(notice?.notice_status)) visible.notice_status = notice.notice_status;
    if (typeof notice?.notice_retryable === 'boolean') {
      visible.notice_retryable = notice.notice_retryable && confirmed && visible.status === 'submitted';
    }
    if (notice?.notice_status === 'pending' && notice.notice_attempted) visible.notice_claimed = true;
    if (['failed', 'uncertain'].includes(notice?.notice_status) && Object.hasOwn(REASONS, notice.notice_reason ?? '')) visible.notice_reason = notice.notice_reason;
    // The shared legacy ledger was full, so this release sent the message without an owner notice.
    if (notice?.overflow === true && notice.notice_status === 'failed' && !notice.notice_attempted) visible.notice_omitted = true;
    const size = Buffer.byteLength(JSON.stringify(visible));
    if (page.length && bytes + size > MAX_PAGE_BYTES) break;
    bytes += size;
    page.push(visible);
    oldest = record;
    positions[pick]--;
  }
  const hasMore = positions.some(pos => pos >= 0);
  return { app: provider.id, session_id: sessionId, messages: page.reverse(),
    next_cursor: hasMore ? makeCursor(oldest, ownerThreadId, provider, sessionId, commit, unread(), shadowRows[positions[2]]) : null,
    has_more: hasMore, warnings: scan.warnings };
}
