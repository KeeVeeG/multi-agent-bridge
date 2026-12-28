// Pure Node.js HTTP+JSON client for OpenCode v2 local service endpoints (anomalyco/opencode@v2.5.0).
import crypto from 'node:crypto';
import { beforeWrite, remainingMs, throwIfStopped } from '../../call-time.mjs';
import { annotateDiag, hashRef } from '../../diagnostics.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import {
  assertSafeNodeDebug,
  compareChannelSortKeys,
  discoverOpenCodeRegistrationsAsync,
  hasLiveOrDamagedRegistration,
  isStopError,
  preDispatchStopError,
  probeOpenCodeService,
  requestBounded,
  resolveLiveOpenCodeService,
} from './service.mjs';

export { probeOpenCodeService };

export const OPENCODE_SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,200}$/;
export const OPENCODE_REGISTRATION_ISSUES_WARNING =
  'Some OpenCode service registration files could not be verified; results may be incomplete.';

const MAX_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 8_000;
const DEFAULT_WRITE_TIMEOUT_MS = 15_000;
const MAX_EPOCH_MS = 8.64e15;

/**
 * Deterministic, collision-free OpenCode prompt ID scoped by canonical sender route + bridge message ID.
 * Strictly satisfies OpenCode SessionMessage.ID (startsWith('msg_')).
 */
export function deterministicPromptId(messageId, { fromKind = '', fromId = '' } = {}) {
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw failure('A non-empty message ID is required for OpenCode delivery.', 'invalid_argument');
  }
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify([fromKind ?? '', fromId ?? '', messageId]))
    .digest('hex')
    .slice(0, 32);
  return `msg_bridge_${hash}`;
}

function validEpochMs(value) {
  if (!Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 && truncated <= MAX_EPOCH_MS ? truncated : null;
}

export function parseEpochMsOrNull(value) {
  if (typeof value === 'number') return validEpochMs(value);
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return validEpochMs(numeric);
    return validEpochMs(Date.parse(trimmed));
  }
  return null;
}

function normalizeUpdatedAt(entry) {
  const raw = entry?.time?.updated ?? entry?.updated_at ?? entry?.updatedAt ??
    entry?.time?.created ?? entry?.created_at ?? entry?.createdAt;
  const ms = parseEpochMsOrNull(raw);
  return ms !== null ? new Date(ms).toISOString() : '';
}

function normalizeSessionEntry(entry, activeMap = {}) {
  const id = entry.id;
  const isRunning = activeMap?.[id]?.type === 'running';
  const explicitStatus = typeof entry.status === 'string' && ['running', 'idle'].includes(entry.status) ? entry.status : null;
  return {
    id,
    title: sanitizeSingleLine(entry.title, 512, '').toWellFormed(),
    status: isRunning ? 'running' : (explicitStatus ?? 'idle'),
    cwd: sanitizeSingleLine(entry.location?.directory ?? entry.directory ?? entry.cwd ?? '', 4096, '', { collapseSpaces: false }).toWellFormed(),
    project_id: sanitizeSingleLine(entry.projectID ?? entry.project_id ?? '', 512, '').toWellFormed(),
    updated_at: normalizeUpdatedAt(entry),
  };
}

function isHiddenOrInvalidSession(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  if (typeof entry.id !== 'string' || !OPENCODE_SESSION_ID_RE.test(entry.id)) return true;
  if (entry.parentID !== undefined && entry.parentID !== null && entry.parentID !== '') return true;
  if (entry.time?.archived !== undefined && entry.time?.archived !== null && entry.time?.archived !== false && entry.time?.archived !== 0) return true;
  if (entry.archived === true) return true;
  return false;
}

function visibleSessions(rawItems, activeMap, limit) {
  const conversations = [];
  for (const entry of rawItems) {
    if (isHiddenOrInvalidSession(entry)) continue;
    conversations.push(normalizeSessionEntry(entry, activeMap));
    if (conversations.length === limit) break;
  }
  return conversations;
}

function serviceIdentity({ origin, address, pid, version, source, channel, sortKey }) {
  return { origin, address, pid, version, source, channel, ...(sortKey !== undefined ? { sortKey } : {}) };
}

function buildHeaders(service, { jsonBody = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (jsonBody) headers['Content-Type'] = 'application/json';
  if (service.authHeader) headers.Authorization = service.authHeader;
  return headers;
}

function parseJsonBody(text) {
  if (!text.trim()) return null;
  return JSON.parse(text);
}

function classifyReadFetchError(error, signal, { afterServiceResolved = false } = {}) {
  throwIfStopped(signal);
  if (isStopError(error)) throw error;
  if (error?.reason === 'access_denied') {
    return error;
  }
  if (error?.code === 'OPENCODE_TIMEOUT') {
    return failure('OpenCode local service did not respond in time.', 'route_unverified', { liveServiceError: true });
  }
  if (error?.code === 'OPENCODE_REDIRECT') {
    return failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified', { liveServiceError: true });
  }
  if (error?.code === 'OPENCODE_NON_LOOPBACK') {
    return failure('OpenCode localhost resolved to a non-loopback address.', 'route_unverified', { deliveryUnknown: false });
  }
  if (error?.code === 'RESPONSE_TOO_LARGE' || error?.code === 'INVALID_UTF8') {
    return failure('OpenCode returned an unreadable response payload.', 'protocol_incompatible', { liveServiceError: true });
  }
  return failure(
    'OpenCode local service is unreachable.',
    'route_unavailable',
    afterServiceResolved ? { liveServiceError: true } : {},
  );
}

function classifyReadStatus(status, { notFoundReason = 'protocol_incompatible', notFoundDetail = 'OpenCode endpoint was not found; upgrade to OpenCode v2 (@opencode/cli >= 2.0).' } = {}) {
  if (status >= 300 && status < 400) {
    return failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified', { liveServiceError: true });
  }
  if (status === 401 || status === 403) {
    return failure('OpenCode service rejected authentication credentials.', 'route_unverified', { liveServiceError: true });
  }
  if (status === 404) {
    return failure(notFoundDetail, notFoundReason);
  }
  if (status === 400) {
    return failure('OpenCode rejected the request parameters.', 'invalid_argument', { liveServiceError: true });
  }
  if (status === 503) {
    return failure('OpenCode service is still starting; retry shortly.', 'route_unavailable', { liveServiceError: true });
  }
  return failure('OpenCode local service returned an error.', 'route_unavailable', { liveServiceError: true });
}

// Panel cursors are opaque and local to the MCP process. Never include a service address or credentials.
const catalogPages = new Map();
const MAX_CATALOG_PAGES = 256;

function rememberPage(service, cursor) {
  if (catalogPages.size >= MAX_CATALOG_PAGES) catalogPages.delete(catalogPages.keys().next().value);
  const token = crypto.randomUUID();
  catalogPages.set(token, { service: serviceIdentity(service), cursor });
  return token;
}

function registrationIndex(registrations, service) {
  return registrations.findLastIndex(reg => reg.origin === service.origin &&
    reg.source === service.source && reg.channel === service.channel &&
    reg.sortKey === service.sortKey &&
    (reg.pid === undefined || reg.pid === service.pid));
}

async function resolveListPage({ discovery, cursor, ...options }) {
  const page = catalogPages.get(cursor);
  const stale = () => failure('Invalid or expired OpenCode pagination cursor. Refresh the list.', 'invalid_argument');
  if (cursor && !page) throw stale();
  const discovered = discovery ?? await discoverOpenCodeRegistrationsAsync(options);
  const all = discovered.registrations;
  const hasLive = registrations => hasLiveOrDamagedRegistration({ registrations }, {
    isAlive: options.isAlive ?? options.opencode?.isAlive,
  });
  let candidates = all;
  if (page) {
    const index = registrationIndex(all, page.service);
    if (index < 0) {
      if (page.cursor || page.service.source !== 'disk' || page.service.sortKey === undefined) throw stale();
      candidates = all.filter(
        r => r.source === 'disk' && typeof r.sortKey === 'string' && r.sortKey !== '' &&
          (page.service.sortKey === '' || compareChannelSortKeys(r.sortKey, page.service.sortKey) > 0),
      );
    } else {
      // Exhaust the selected service's own cursor before advancing to a sibling with no cursor.
      candidates = page.cursor ? [all[index]] : all.slice(index + 1);
    }
    if (!hasLive(candidates)) throw stale();
  }
  let service;
  try {
    service = await resolveLiveOpenCodeService({
      ...options,
      discovery: { ...discovered, registrations: candidates, issues: page ? [] : discovered.issues },
      expectedService: page?.cursor ? page.service : undefined,
    });
  } catch (error) {
    if (page?.cursor && error?.serviceChanged) throw stale();
    throw error;
  }
  const hasMoreChannels = hasLive(all.slice(registrationIndex(all, service) + 1));
  const hasIssues = !page && (discovered.issues?.length ?? 0) > 0;
  return { service, upstreamCursor: page?.cursor, hasMoreChannels, hasIssues };
}

const FAILURE_PRIORITY = {
  access_denied: 6,
  protocol_incompatible: 5,
  state_unavailable: 4,
  invalid_argument: 4,
  route_unverified: 3,
  route_unavailable: 1,
};

function selectWorstFailure(failures) {
  let best = failures[0];
  for (const item of failures.slice(1)) {
    const itemPrio = FAILURE_PRIORITY[item?.reason] ?? 0;
    const bestPrio = FAILURE_PRIORITY[best?.reason] ?? 0;
    if (itemPrio > bestPrio || (itemPrio === bestPrio && item?.liveServiceError && !best?.liveServiceError)) {
      best = item;
    }
  }
  return best;
}

async function fetchSessionsPage(service, { limit, upstreamCursor, signal, readTimeoutMs, env }) {
  const params = new URLSearchParams({
    parentID: 'null',
    archived: 'false',
    order: 'desc',
    limit: String(limit),
  });
  if (upstreamCursor) params.set('cursor', upstreamCursor);

  const headers = buildHeaders(service);

  const activeController = new AbortController();
  const onSignalAbort = () => activeController.abort(signal.reason);
  signal?.addEventListener('abort', onSignalAbort, { once: true });
  if (signal?.aborted) onSignalAbort();

  let sessionsRes;
  let activeRes;
  try {
    const rem = remainingMs(signal);
    const sessionsReq = requestBounded(`${service.origin}/api/session?${params.toString()}`, {
      method: 'GET',
      pinnedAddress: service.address,
      headers,
      maxBytes: MAX_LIST_RESPONSE_BYTES,
      shouldReadBody: status => status === 200,
      signal,
      timeoutMs: readTimeoutMs,
      env,
      fetchImpl: service.fetchImpl,
      lookupImpl: service.lookupImpl,
    }).then(
      res => {
        if (res.status !== 200) activeController.abort();
        return res;
      },
      error => {
        activeController.abort();
        throw classifyReadFetchError(error, signal, { afterServiceResolved: true });
      },
    );

    const activeReq = rem > 500
      ? (() => {
          const activeBudget = Math.min(readTimeoutMs, 2_500, Math.max(1, Math.trunc(rem - 500)));
          return requestBounded(`${service.origin}/api/session/active`, {
            method: 'GET',
            pinnedAddress: service.address,
            headers,
            maxBytes: MAX_SINGLE_RESPONSE_BYTES,
            shouldReadBody: status => status === 200,
            signal: activeController.signal,
            timeoutMs: activeBudget,
            env,
            fetchImpl: service.fetchImpl,
            lookupImpl: service.lookupImpl,
          }).catch(error => {
            throwIfStopped(signal);
            if (error?.reason === 'access_denied') throw error;
            return { status: 0, text: '' };
          });
        })()
      : Promise.resolve({ status: 0, text: '' });

    [sessionsRes, activeRes] = await Promise.all([sessionsReq, activeReq]);
  } finally {
    activeController.abort();
    signal?.removeEventListener('abort', onSignalAbort);
  }

  if (sessionsRes.status !== 200) {
    throw classifyReadStatus(sessionsRes.status);
  }
  if (activeRes.status === 401 || activeRes.status === 403) {
    throw classifyReadStatus(activeRes.status);
  }

  let sessionsBody;
  try {
    sessionsBody = parseJsonBody(sessionsRes.text);
  } catch {
    throw failure('OpenCode returned an unreadable session list.', 'protocol_incompatible', { liveServiceError: true });
  }

  const rawItems = Array.isArray(sessionsBody) ? sessionsBody
    : (sessionsBody && typeof sessionsBody === 'object' && Array.isArray(sessionsBody.data) ? sessionsBody.data : null);
  if (!rawItems) {
    throw failure('OpenCode returned an incompatible session list payload.', 'protocol_incompatible', { liveServiceError: true });
  }

  let activeMap = {};
  if (activeRes.status === 200) {
    try {
      const activeBody = parseJsonBody(activeRes.text);
      if (activeBody && typeof activeBody === 'object' && !Array.isArray(activeBody)) {
        const candidate = activeBody.data && typeof activeBody.data === 'object' && !Array.isArray(activeBody.data)
          ? activeBody.data
          : activeBody;
        activeMap = candidate;
      }
    } catch {
      // Optional active-status enrichment degrades gracefully if malformed.
    }
  }

  const rawNext = sessionsBody && typeof sessionsBody === 'object' && !Array.isArray(sessionsBody)
    ? sessionsBody.cursor?.next
    : null;
  const next = typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;
  if (next?.length > 512) {
    throw failure('OpenCode returned an invalid pagination cursor.', 'protocol_incompatible', { liveServiceError: true });
  }
  if (upstreamCursor && next === upstreamCursor) {
    throw failure('OpenCode returned a non-advancing pagination cursor.', 'protocol_incompatible', { liveServiceError: true });
  }

  return { rawItems, activeMap, next };
}

async function collectAllChannelSessions({
  env,
  discovery,
  limit,
  signal,
  opencode,
  platform,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  timeoutMs,
  readTimeoutMs,
  fallbackToOsHome,
}) {
  assertSafeNodeDebug(env);
  const resolveOptions = {
    env,
    signal,
    opencode,
    platform,
    fetchImpl,
    lookupImpl,
    fsImpl,
    isAlive,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fallbackToOsHome,
  };
  const discovered = discovery ?? await discoverOpenCodeRegistrationsAsync(resolveOptions);
  const all = discovered.registrations ?? [];
  if (all.length === 0) {
    await resolveLiveOpenCodeService({ ...resolveOptions, discovery: discovered });
  }

  const effectiveIsAlive = isAlive ?? opencode?.isAlive;
  const isLive = registrations => hasLiveOrDamagedRegistration({ registrations }, {
    ...(effectiveIsAlive ? { isAlive: effectiveIsAlive } : {}),
  });

  const conversations = [];
  const seenIds = new Set();
  const failures = [...(discovered.issues ?? [])];
  const warnings = new Set();
  let succeededChannels = 0;
  let channelFailed = false;
  let hasMore = false;

  for (let index = 0; index < all.length; index++) {
    throwIfStopped(signal);
    const reg = all[index];
    if (conversations.length >= limit) {
      if (isLive(all.slice(index))) hasMore = true;
      break;
    }
    if (!isLive([reg])) {
      failures.push(failure(
        'OpenCode local service registration refers to a process that is no longer running.',
        'route_unavailable',
        { deliveryUnknown: false },
      ));
      continue;
    }
    try {
      const service = await resolveLiveOpenCodeService({
        ...resolveOptions,
        discovery: { configured: true, registrations: [reg], issues: [] },
      });
      const page = await fetchSessionsPage(service, {
        limit,
        upstreamCursor: undefined,
        signal,
        readTimeoutMs,
        env,
      });
      succeededChannels++;
      if (page.next) hasMore = true;
      for (const entry of page.rawItems) {
        if (isHiddenOrInvalidSession(entry)) continue;
        if (seenIds.has(entry.id)) continue;
        if (conversations.length < limit) {
          seenIds.add(entry.id);
          conversations.push(normalizeSessionEntry(entry, page.activeMap));
        } else {
          hasMore = true;
          break;
        }
      }
    } catch (error) {
      throwIfStopped(signal);
      if (isStopError(error)) throw error;
      if (error?.reason === 'access_denied') throw error;
      failures.push(error);
      channelFailed = true;
    }
  }

  if (succeededChannels === 0) {
    throw selectWorstFailure(failures) ?? failure(
      'No OpenCode v2 local service registration was found. Start OpenCode v2 (without --standalone).',
      'route_unavailable',
    );
  }

  if ((discovered.issues?.length ?? 0) > 0) {
    warnings.add(OPENCODE_REGISTRATION_ISSUES_WARNING);
  }
  if (channelFailed) {
    warnings.add('Some OpenCode service channels could not be queried; results may be incomplete.');
  }
  if (hasMore) {
    warnings.add('Additional OpenCode sessions may remain beyond the requested limit.');
  }

  annotateDiag({ counts: { returned: conversations.length } });
  return { conversations, nextCursor: null, warnings: [...warnings] };
}

/**
 * List root, non-archived OpenCode sessions along with live running/idle status.
 */
export async function listOpenCodeSessions({
  env = process.env,
  discovery,
  limit = 20,
  cursor,
  collectChannels = false,
  paginate = true,
  signal,
  opencode,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  platform = process.platform,
  timeoutMs,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 512)) {
    throw failure('Invalid OpenCode pagination cursor.', 'invalid_argument');
  }
  if (cursor !== undefined && (collectChannels || !paginate)) {
    throw failure('Pagination cursor is not supported when pagination is disabled.', 'invalid_argument');
  }

  if (opencode?.list) {
    const res = await opencode.list({ limit, cursor, signal });
    const rawItems = Array.isArray(res?.conversations) ? res.conversations
      : Array.isArray(res?.data) ? res.data : [];
    const activeMap = res?.active && typeof res.active === 'object' ? res.active : {};
    const conversations = visibleSessions(rawItems, activeMap, limit);
    const rawNext = res?.nextCursor ?? res?.next_cursor ?? res?.cursor?.next ?? null;
    const nextCursor = paginate && typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;
    annotateDiag({ counts: { returned: conversations.length } });
    return {
      conversations,
      nextCursor,
      warnings: Array.isArray(res?.warnings) ? [...res.warnings] : [],
    };
  }

  const readTimeoutMs = timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  if (collectChannels) {
    return collectAllChannelSessions({
      env,
      discovery,
      limit,
      signal,
      opencode,
      platform,
      fetchImpl,
      lookupImpl,
      fsImpl,
      isAlive,
      timeoutMs,
      readTimeoutMs,
      fallbackToOsHome,
    });
  }

  const { service, upstreamCursor, hasMoreChannels, hasIssues } = await resolveListPage({
    env,
    discovery,
    cursor,
    signal,
    opencode,
    platform,
    fetchImpl,
    lookupImpl,
    fsImpl,
    isAlive,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fallbackToOsHome,
  });
  const { rawItems, activeMap, next } = await fetchSessionsPage(service, {
    limit,
    upstreamCursor,
    signal,
    readTimeoutMs,
    env,
  });

  const conversations = visibleSessions(rawItems, activeMap, limit);
  const nextCursor = paginate && (next || hasMoreChannels) ? rememberPage(service, next) : null;
  const warnings = hasIssues ? [OPENCODE_REGISTRATION_ISSUES_WARNING] : [];

  annotateDiag({ counts: { returned: conversations.length } });
  return { conversations, nextCursor, warnings };
}

function registrationFingerprint(discovered) {
  const regs = (discovered?.registrations ?? []).map(
    reg => `${reg.origin}|${reg.source}|${reg.channel}|${reg.sortKey ?? ''}|${reg.pid ?? ''}`,
  );
  return `${discovered?.issues?.length ?? 0}\n${regs.join('\n')}`;
}

/**
 * Look up a single OpenCode session by exact ID to verify existence, parentID (subagent), and archived state.
 */
export async function getOpenCodeSession({
  sessionId,
  discovery,
  env = process.env,
  signal,
  opencode,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  platform = process.platform,
  timeoutMs,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (typeof sessionId !== 'string' || !OPENCODE_SESSION_ID_RE.test(sessionId)) {
    throw failure('Invalid OpenCode session ID.', 'invalid_argument');
  }
  annotateDiag({ target_ref: hashRef('target', sessionId) });

  if (opencode?.get) {
    const raw = await opencode.get({ sessionId, signal });
    if (!raw || typeof raw !== 'object') {
      throw failure('The selected OpenCode session was not found.', 'target_unavailable');
    }
    if (raw.session && typeof raw.session === 'object') {
      const data = raw.session;
      return {
        session: normalizeSessionEntry({ ...data, id: data.id ?? sessionId }),
        isChild: Boolean(raw.isChild ?? data.parentID),
        isArchived: Boolean(raw.isArchived ?? data.time?.archived ?? data.archived),
      };
    }
    return {
      session: normalizeSessionEntry({ ...raw, id: raw.id ?? sessionId }),
      isChild: Boolean(raw.parentID),
      isArchived: Boolean(raw.time?.archived || raw.archived === true),
    };
  }

  assertSafeNodeDebug(env);
  const discoverOptions = {
    env,
    signal,
    opencode,
    platform,
    fsImpl,
    fallbackToOsHome,
  };
  const initialDiscovery = discovery ?? await discoverOpenCodeRegistrationsAsync(discoverOptions);
  const resolveOptions = {
    readSession: service => readOpenCodeSession(service, { sessionId, env, signal, timeoutMs }),
    env,
    signal,
    opencode,
    platform,
    fetchImpl,
    lookupImpl,
    fsImpl,
    isAlive,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fallbackToOsHome,
  };
  try {
    return await resolveLiveOpenCodeService({ ...resolveOptions, discovery: initialDiscovery });
  } catch (error) {
    if (
      error?.reason !== 'target_unavailable' ||
      !(initialDiscovery.registrations.some(r => r.fromDisk) || initialDiscovery.configured)
    ) {
      throw error;
    }
    throwIfStopped(signal);
    const freshDiscovery = await discoverOpenCodeRegistrationsAsync(discoverOptions);
    if (registrationFingerprint(freshDiscovery) === registrationFingerprint(initialDiscovery)) {
      throw error;
    }
    return resolveLiveOpenCodeService({ ...resolveOptions, discovery: freshDiscovery });
  }
}

async function readOpenCodeSession(service, { sessionId, env, signal, timeoutMs }) {
  let response;
  try {
    response = await requestBounded(`${service.origin}/api/session/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      pinnedAddress: service.address,
      headers: buildHeaders(service),
      maxBytes: MAX_SINGLE_RESPONSE_BYTES,
      shouldReadBody: status => status === 200,
      signal,
      timeoutMs: timeoutMs ?? DEFAULT_READ_TIMEOUT_MS,
      env,
      fetchImpl: service.fetchImpl,
      lookupImpl: service.lookupImpl,
    });
  } catch (error) {
    throw classifyReadFetchError(error, signal, { afterServiceResolved: true });
  }

  if (response.status !== 200) {
    throw classifyReadStatus(response.status, {
      notFoundReason: 'target_unavailable',
      notFoundDetail: 'The selected OpenCode session was not found.',
    });
  }

  let body;
  try {
    body = parseJsonBody(response.text);
  } catch {
    throw failure('OpenCode returned an unreadable session record.', 'protocol_incompatible', { liveServiceError: true });
  }

  const data = body && typeof body === 'object' && !Array.isArray(body) &&
    body.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data
    : body;

  if (!data || typeof data !== 'object' || Array.isArray(data) || data.id !== sessionId) {
    throw failure('OpenCode returned a mismatched or incompatible session record.', 'protocol_incompatible', { liveServiceError: true });
  }

  const isChild = Boolean(data.parentID !== undefined && data.parentID !== null && data.parentID !== '');
  const isArchived = Boolean(
    (data.time?.archived !== undefined && data.time?.archived !== null && data.time?.archived !== false && data.time?.archived !== 0) ||
    data.archived === true,
  );

  return {
    session: normalizeSessionEntry(data),
    isChild,
    isArchived,
    serviceIdentity: serviceIdentity(service),
  };
}

function classifyConflictError(body, rawText) {
  const parts = [];
  if (body && typeof body === 'object') {
    for (const candidate of [body.code, body.type, body.message, body.error, body.error?.code, body.error?.type, body.error?.message]) {
      if (typeof candidate === 'string') parts.push(candidate);
    }
  }
  if (typeof rawText === 'string' && rawText) parts.push(rawText.slice(0, 512));
  const combined = parts.join(' ');
  const normalized = combined.replace(/[_-]+/g, ' ');
  if (/\b(?:archived|closed|deleted|inactive|ended)\b/i.test(normalized)) {
    annotateDiag({ detail: 'opencode_conflict_archived' });
    return failure('The selected OpenCode session is closed or archived.', 'target_unavailable', { deliveryUnknown: false });
  }
  const hasEnoent = /\benoent\b|no such file or directory/i.test(normalized);
  const hasPathFailure = /\b(?:directory|worktree|workspace|path|cwd|folder|repo(?:sitory)?)\b/i.test(normalized) &&
    /\b(?:enoent|not\s+found|missing|absent|unavailable|removed|gone|does not exist|no longer exists)\b/i.test(normalized);
  if (hasEnoent || hasPathFailure) {
    annotateDiag({ detail: 'opencode_conflict_archived' });
    return failure('The selected OpenCode session directory or worktree is unavailable.', 'target_unavailable', { deliveryUnknown: false });
  }
  if (/\b(?:busy|compacting|locked|in\s+progress|inprogress|queue\s+(?:is\s+)?full|queuefull|already\s+running|rate\s+limit(?:ed)?|ratelimit(?:ed)?)\b/i.test(normalized)) {
    annotateDiag({ detail: 'opencode_conflict_busy' });
    return failure('OpenCode session is currently busy. Retry with the same message ID.', 'target_busy', { deliveryUnknown: false });
  }
  annotateDiag({ detail: 'opencode_conflict_id' });
  return failure('OpenCode rejected this message due to a conflicting message ID.', 'id_conflict', { deliveryUnknown: false });
}

/**
 * Queue an idempotent prompt into an OpenCode v2 session via POST /api/session/:id/prompt.
 */
export async function sendOpenCodePrompt({
  sessionId,
  expectedService,
  messageId,
  fromKind,
  fromId,
  text,
  metadata,
  env = process.env,
  signal,
  opencode,
  fetchImpl,
  lookupImpl,
  fsImpl,
  isAlive,
  platform = process.platform,
  timeoutMs,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (typeof sessionId !== 'string' || !OPENCODE_SESSION_ID_RE.test(sessionId)) {
    throw failure('Invalid OpenCode session ID.', 'invalid_argument');
  }
  annotateDiag({ target_ref: hashRef('target', sessionId) });
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
    throw failure('Message text must be valid non-empty Unicode.', 'invalid_argument');
  }
  const effectiveFromKind = fromKind ?? (typeof metadata?.bridge_from_app === 'string' ? metadata.bridge_from_app : '');
  const effectiveFromId = fromId ?? (typeof metadata?.bridge_from_id === 'string' ? metadata.bridge_from_id : '');
  const id = deterministicPromptId(messageId, { fromKind: effectiveFromKind, fromId: effectiveFromId });

  if (opencode?.send) {
    beforeWrite(signal);
    const res = await opencode.send({
      sessionId,
      messageId,
      id,
      text,
      delivery: 'queue',
      resume: true,
      ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
      signal,
    });
    const queueId = typeof res?.queue_id === 'string' && res.queue_id ? res.queue_id
      : typeof res?.id === 'string' && res.id ? res.id : id;
    return { status: 'queued', queue_id: queueId, acknowledged: true };
  }

  assertSafeNodeDebug(env);
  const writeTimeoutMs = timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const service = await resolveLiveOpenCodeService({
    expectedService,
    env,
    signal,
    opencode,
    platform,
    fetchImpl,
    lookupImpl,
    fsImpl,
    isAlive,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fallbackToOsHome,
  });

  const payload = {
    id,
    text,
    delivery: 'queue',
    resume: true,
    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
  };

  // Pre-write gate: a pre-cancelled or out-of-budget call never dispatches the HTTP POST.
  beforeWrite(signal);

  let response;
  try {
    response = await requestBounded(`${service.origin}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      pinnedAddress: service.address,
      headers: buildHeaders(service, { jsonBody: true }),
      body: JSON.stringify(payload),
      maxBytes: MAX_SINGLE_RESPONSE_BYTES,
      shouldReadBody: status => (status >= 200 && status < 300) || status === 409,
      signal,
      timeoutMs: writeTimeoutMs,
      env,
      fetchImpl: service.fetchImpl,
      lookupImpl: service.lookupImpl,
    });
  } catch (error) {
    if (error?.deliveryUnknown === false && error?.reason) {
      try {
        throwIfStopped(signal);
      } catch (stopErr) {
        throw preDispatchStopError(stopErr);
      }
      throw error;
    }
    // Once POST /prompt is dispatched, any timeout, abort, or transport failure leaves delivery unconfirmed.
    throw failure(
      'OpenCode service did not confirm prompt delivery; the message may have already been queued.',
      'delivery_unconfirmed',
      { deliveryUnknown: true, ...(error?.name === 'AbortError' || signal?.aborted ? { name: 'AbortError' } : {}) },
    );
  }

  if (response.status >= 200 && response.status < 300) {
    let body;
    try {
      body = parseJsonBody(response.text);
    } catch {
      throw failure(
        'OpenCode accepted the prompt request, but its confirmation payload could not be read.',
        'delivery_unconfirmed',
        { deliveryUnknown: true },
      );
    }
    // OpenCode returns the admitted inbox item with the caller-supplied message ID.
    const item = body?.data ?? body;
    if (item?.id !== id || (item.sessionID !== undefined && item.sessionID !== sessionId)) {
      annotateDiag({ detail: 'opencode_missing_queue_id', delivered: 'unknown' });
      throw failure(
        'OpenCode accepted the prompt request without confirming this message in the selected session.',
        'delivery_unconfirmed',
        { deliveryUnknown: true },
      );
    }
    return { status: 'queued', queue_id: id, acknowledged: true };
  }

  if (response.status === 404) {
    throw failure('The selected OpenCode session was not found.', 'target_unavailable');
  }
  if (response.status === 400) {
    throw failure('OpenCode rejected the prompt request as invalid.', 'invalid_argument');
  }
  if (response.status === 401 || response.status === 403) {
    throw failure('OpenCode service rejected authentication credentials.', 'route_unverified');
  }
  if (response.status === 409) {
    let body = null;
    try {
      body = parseJsonBody(response.text);
    } catch { /* fall back to default conflict classification */ }
    throw classifyConflictError(body, response.text);
  }
  if (response.status === 429) {
    throw failure(
      'OpenCode session is temporarily busy or rate-limited. Retry with the same message ID.',
      'target_busy',
      { deliveryUnknown: false },
    );
  }
  if (response.status >= 500) {
    throw failure(
      'OpenCode service returned a server error after receiving the prompt.',
      'delivery_unconfirmed',
      { deliveryUnknown: true },
    );
  }
  if (response.status >= 300 && response.status < 400) {
    throw failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified');
  }
  throw failure('OpenCode rejected the prompt request.', 'request_rejected');
}
