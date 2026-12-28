// Fail-closed per-call OpenCode caller verification via _meta['ai.opencode/sessionID'].
import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { readEnv } from './binary.mjs';
import { getOpenCodeSession, OPENCODE_SESSION_ID_RE } from './client.mjs';
import { discoverOpenCodeRegistrationsAsync, hasLiveOrDamagedRegistration, isStopError } from './service.mjs';

export const OPENCODE_META_KEY = 'ai.opencode/sessionID';
export const STANDALONE_REPLY_HINT = 'Return transport to the sender’s standalone OpenCode session is not verified.';

function callerError(message, reason = 'caller_invalid') {
  return failure(message, reason, { application: 'opencode' });
}

export function validateOpenCodeSessionId(id, { reason = 'invalid_argument' } = {}) {
  if (typeof id !== 'string' || !OPENCODE_SESSION_ID_RE.test(id)) {
    throw failure(
      'An exact OpenCode session ID (ses_...) is required.',
      reason,
      reason === 'caller_invalid' ? { application: 'opencode' } : {},
    );
  }
  return id;
}

/**
 * Returns true when _meta['ai.opencode/sessionID'] is present and valid.
 * Throws caller_invalid if the key is present with a non-string or malformed value.
 */
export function hasOpenCodeCallerMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (!Object.hasOwn(meta, OPENCODE_META_KEY)) return false;
  const raw = meta[OPENCODE_META_KEY];
  if (typeof raw !== 'string' || !OPENCODE_SESSION_ID_RE.test(raw)) {
    throw callerError('Invalid OpenCode session identity in MCP metadata.');
  }
  return true;
}

function hasExplicitServiceOverride({ env, opencode, platform }) {
  return Boolean(
    opencode ||
    readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform) ||
    readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim(),
  );
}

/**
 * Resolve and verify the calling OpenCode conversation from per-call MCP metadata.
 * - Requires trusted OpenCode context (opencodeClient === true || env.MULTI_AGENT_BRIDGE_CLIENT === 'opencode').
 * - Fails closed if _meta['ai.opencode/sessionID'] is missing or malformed.
 * - Verifies existence, rejects subagent sessions (parentID -> access_denied), and rejects archived sessions
 *   whenever an explicit override, live service registration, or damaged registration exists.
 * - Allows verified outbound calls in standalone mode (opencode --standalone) ONLY when no explicit override
 *   and no live or damaged registration exists on disk.
 */
export async function resolveOpenCodeCaller({
  metadata = {},
  env = process.env,
  signal,
  opencode,
  opencodeClient = false,
  verify = true,
  platform = process.platform,
  timeoutMs,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  const trustedClient = opencodeClient === true || readEnv(env, 'MULTI_AGENT_BRIDGE_CLIENT', platform) === 'opencode';
  const hasMeta = hasOpenCodeCallerMetadata(metadata);

  if (!trustedClient && !hasMeta) {
    throw callerError('Could not identify the calling OpenCode session.');
  }
  if (!trustedClient) {
    throw callerError('OpenCode caller metadata is only accepted from an OpenCode client.');
  }
  if (!hasMeta) {
    throw callerError('The calling OpenCode session identity is unavailable in this tool call.');
  }

  const sessionId = validateOpenCodeSessionId(metadata[OPENCODE_META_KEY], { reason: 'caller_invalid' });
  const effectiveFallback = fallbackToOsHome ?? (env === process.env);
  const explicitOverride = hasExplicitServiceOverride({ env, opencode, platform });
  const discovered = explicitOverride
    ? null
    : await discoverOpenCodeRegistrationsAsync({ env, platform, fallbackToOsHome: effectiveFallback, signal });
  const mustVerify = explicitOverride || hasLiveOrDamagedRegistration(discovered);

  if (!mustVerify) {
    return {
      kind: 'opencode',
      sessionId,
      standalone: true,
      replyHint: STANDALONE_REPLY_HINT,
    };
  }

  try {
    const info = await getOpenCodeSession({
      sessionId,
      discovery: discovered,
      env,
      signal,
      opencode,
      platform,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      fallbackToOsHome: effectiveFallback,
    });
    if (info.isChild) {
      throw callerError('Only main OpenCode conversations may use bridge tools; subagent calls are refused.', 'access_denied');
    }
    if (info.isArchived) {
      throw callerError('The calling OpenCode session is archived.');
    }
    return { kind: 'opencode', sessionId, standalone: false };
  } catch (error) {
    throwIfStopped(signal);
    if (isStopError(error)) throw error;
    if (error.reason === 'access_denied' || error.reason === 'caller_invalid') {
      throw error;
    }
    if (error.reason === 'target_unavailable') {
      throw callerError('The calling OpenCode session does not exist.');
    }
    if (error.reason === 'state_unavailable') {
      throw callerError(error.message || 'OpenCode service registration file could not be verified.', 'state_unavailable');
    }
    if (error.reason === 'invalid_argument') {
      throw callerError(error.message || 'OpenCode service configuration is invalid.', 'invalid_argument');
    }
    if (error.reason === 'protocol_incompatible') {
      throw callerError(error.message || 'OpenCode service is incompatible. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).', 'protocol_incompatible');
    }
    // Fail closed whenever an explicit override, live registration, or live service error prevents verification.
    if (verify || explicitOverride || mustVerify || error.liveServiceError) {
      throw callerError('Could not verify the calling OpenCode session with the local service.', 'caller_unverified');
    }
    throw callerError(error.message || 'Could not verify the calling OpenCode session.', error.reason ?? 'caller_unverified');
  }
}
