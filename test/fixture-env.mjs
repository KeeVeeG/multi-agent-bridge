import path from 'node:path';

const prefixes = ['MULTI_AGENT_BRIDGE_', 'CLAUDE_CODEX_BRIDGE_', 'CODEX_CLAUDE_BRIDGE_',
  'ANTIGRAVITY_', 'OPENCODE_', 'CLAUDE_CODE_MESSAGING_'];
const excluded = new Set([
  'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'HOME', 'USERPROFILE', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA',
  'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
]);

// Keep OS launch settings, but never discover a caller or service from the developer's profile.
export function cleanBaseEnv(root, overrides = {}, ambient = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(ambient)) {
    const key = name.toUpperCase();
    if (!excluded.has(key) && !prefixes.some(prefix => key.startsWith(prefix))) env[name] = value;
  }
  return {
    ...env, HOME: root, USERPROFILE: root,
    APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'),
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_STATE_HOME: path.join(root, 'xdg-state-empty'),
    OPENCODE_CONFIG_DIR: path.join(root, 'xdg-config', 'opencode'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), CODEX_HOME: path.join(root, 'codex-home'),
    MULTI_AGENT_BRIDGE_DAEMON: 'off', ...overrides,
  };
}
