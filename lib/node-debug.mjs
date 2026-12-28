import { debuglog } from 'node:util';

export const UNSAFE_NODE_DEBUG_NAMESPACES = Object.freeze([
  'child_process',
  'net',
  'http',
  'https',
  'tls',
  'http2',
  'stream',
]);

function readEnvInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  const upper = targetKey.toUpperCase();
  let found;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) found = env[key];
  }
  return found;
}

function matchesUnsafeNodeDebug(raw) {
  if (typeof raw !== 'string') return false;
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const escaped = token.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*+/g, '*').replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`);
    if (UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => re.test(namespace))) return true;
  }
  return false;
}

/**
 * True when Node's built-in tracing could log plaintext message bodies, child process
 * environments, or loopback/TLS headers (including ANTIGRAVITY_CSRF_TOKEN).
 */
export function hasUnsafeNodeDebug(env = process.env) {
  const nativeDebug = readEnvInsensitive(env, 'NODE_DEBUG_NATIVE');
  if (typeof nativeDebug === 'string' ? nativeDebug.trim().length > 0 : Boolean(nativeDebug)) return true;
  if (matchesUnsafeNodeDebug(readEnvInsensitive(env, 'NODE_DEBUG'))) return true;
  if (env === process.env) {
    return UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => debuglog(namespace).enabled);
  }
  return false;
}

export const UNSAFE_NODE_DEBUG_ADVICE =
  'disable NODE_DEBUG child_process tracing (and net, http, https, tls, http2, stream, or NODE_DEBUG_NATIVE tracing), which logs message text, headers, and environments.';
