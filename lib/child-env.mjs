import path from 'node:path';

export const WIN32_DRIVE_ABS = /^[A-Za-z]:\\/;

const SECRET_CHILD_ENV_KEYS = new Set([
  'OPENCODE_SERVER_PASSWORD',
  'MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_THREAD_ID',
]);

/** Remove runtime credentials/identifiers before spawning unrelated child processes. */
export function scrubChildEnv(env = process.env) {
  const copy = {};
  for (const key of Object.keys(env || {})) {
    const upper = key.toUpperCase();
    if (!upper.startsWith('ANTIGRAVITY_') && !SECRET_CHILD_ENV_KEYS.has(upper)) {
      copy[key] = env[key];
    }
  }
  return copy;
}

/** Minimal allowlisted environment for /usr/bin/ssh so SendEnv * cannot leak bridge secrets. */
export function sshChildEnv(env = process.env) {
  const allowed = {};
  for (const key of Object.keys(env || {})) {
    if (key === 'HOME' || key === 'USER' || key === 'PATH' || key === 'SSH_AUTH_SOCK' ||
        key === 'LANG' || key.startsWith('LC_')) {
      if (env[key] !== undefined) allowed[key] = env[key];
    }
  }
  return allowed;
}

/** Return validated %SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe (never bare PATH lookup). */
export function pinnedPowerShellPath(env = process.env) {
  let raw;
  if (env && typeof env === 'object') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'SYSTEMROOT') raw = env[key];
    }
  }
  if (raw === undefined) raw = 'C:\\Windows';
  const normalized = typeof raw === 'string' && raw.trim() ? path.win32.normalize(raw) : '';
  if (!WIN32_DRIVE_ABS.test(normalized)) {
    throw new Error('SystemRoot must be a local Windows drive path.');
  }
  return path.win32.join(normalized, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** True when a candidate path is an absolute local-drive path on win32 or absolute POSIX path elsewhere. */
export function isLocalAbsolutePath(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  if (platform === 'win32') return WIN32_DRIVE_ABS.test(path.win32.normalize(candidate));
  return path.posix.isAbsolute(candidate);
}
