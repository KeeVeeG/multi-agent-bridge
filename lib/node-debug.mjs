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

function readEnvValue(env, targetKey, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, targetKey) ? env[targetKey] : undefined;
  const upper = targetKey.toUpperCase();
  let found;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) found = env[key];
  }
  return found;
}

function tokenizeNodeOptions(raw) {
  if (typeof raw !== 'string') return [];
  const tokens = [];
  let current = '';
  let inToken = false;
  let inQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < raw.length) current += raw[++i];
      else if (ch === '"') inQuote = false;
      else current += ch;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function isUnsafeTlsOption(token) {
  if (typeof token !== 'string' || !token.startsWith('--')) return false;
  const eq = token.indexOf('=');
  const flag = (eq >= 0 ? token.slice(0, eq) : token).replaceAll('_', '-');
  return flag === '--trace-tls' || flag === '--tls-keylog';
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
 * environments, TLS session keys, or loopback/TLS headers (including ANTIGRAVITY_CSRF_TOKEN).
 */
export function hasUnsafeNodeDebug(env = process.env, { platform = process.platform } = {}) {
  const nativeDebug = readEnvValue(env, 'NODE_DEBUG_NATIVE', platform);
  if (typeof nativeDebug === 'string' ? nativeDebug.trim().length > 0 : Boolean(nativeDebug)) return true;
  if (matchesUnsafeNodeDebug(readEnvValue(env, 'NODE_DEBUG', platform))) return true;
  if (tokenizeNodeOptions(readEnvValue(env, 'NODE_OPTIONS', platform)).some(isUnsafeTlsOption)) return true;
  if (env === process.env) {
    if (process.execArgv.some(isUnsafeTlsOption)) return true;
    return UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => debuglog(namespace).enabled);
  }
  return false;
}

export const UNSAFE_NODE_DEBUG_ADVICE =
  'disable NODE_DEBUG child_process tracing (and net, http, https, tls, http2, stream, NODE_DEBUG_NATIVE, --trace-tls, or --tls-keylog tracing), which logs message text, headers, TLS secrets, and environments.';
