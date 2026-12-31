#!/usr/bin/env node
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMainModule } from '../lib/entry-point.mjs';
import { waitForSharingRetry } from '../lib/state-files.mjs';
import { validateSshHostAlias } from '../lib/providers/codex/ssh.mjs';
import { validateLoopbackUrl } from '../lib/providers/opencode/service.mjs';

export const PLUGIN_NAME = 'multi-agent-bridge';
export const PACKAGE_NAME = 'multi-agent-bridge';
export const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const NATIVE_DIRECTORY = 'compatibility/native';
export const COMMON_RUNTIME_FILES = [
  '.codex-plugin/plugin.json', '.claude-plugin/plugin.json',
  'hooks/antigravity-caller.mjs', 'hooks/hooks.json', 'hooks/receive.js',
  'lib/bridge-history.mjs', 'lib/bridge-service.mjs', 'lib/call-store.mjs', 'lib/call-time.mjs',
  'lib/child-env.mjs', 'lib/delivery.mjs', 'lib/diagnostics.mjs', 'lib/entry-point.mjs', 'lib/history-ledger-reader.mjs',
  'lib/ledger-worker.mjs', 'lib/legacy-environment.mjs', 'lib/local-socket.mjs', 'lib/manual-ledger.mjs',
  'lib/manual-service.mjs', 'lib/node-debug.mjs', 'lib/outcome.mjs', 'lib/peer-framing.mjs',
  'lib/provider-ids.mjs',
  'lib/state-directory.mjs', 'lib/state-files.mjs', 'lib/state-lock.mjs', 'lib/store.mjs',
  'lib/providers/index.mjs',
  'lib/providers/antigravity/binary.mjs', 'lib/providers/antigravity/caller.mjs',
  'lib/providers/antigravity/client.mjs', 'lib/providers/antigravity/host.mjs', 'lib/providers/antigravity/index.mjs',
  'lib/providers/claude/history.mjs', 'lib/providers/claude/index.mjs', 'lib/providers/claude/mod-inbox.mjs',
  'lib/providers/claude/mod-receiver.mjs', 'lib/providers/claude/process.mjs', 'lib/providers/claude/sessions.mjs',
  'lib/providers/codex/binary.mjs', 'lib/providers/codex/daemon.mjs', 'lib/providers/codex/desktop.mjs',
  'lib/providers/codex/host.mjs', 'lib/providers/codex/index.mjs', 'lib/providers/codex/settings.mjs',
  'lib/providers/codex/ssh.mjs', 'lib/providers/codex/ws-jsonrpc.mjs',
  'lib/providers/dsh/index.mjs', 'lib/providers/dsh/messages.mjs', 'lib/providers/dsh/plugin.mjs',
  'lib/providers/dsh/runtime.mjs', 'lib/providers/dsh/transport.mjs',
  'lib/providers/opencode/binary.mjs', 'lib/providers/opencode/caller.mjs',
  'lib/providers/opencode/client.mjs', 'lib/providers/opencode/index.mjs', 'lib/providers/opencode/service.mjs',
  'scripts/antigravity-host.mjs', 'scripts/diagnostics.mjs', 'scripts/install-dsh.mjs', 'scripts/install.mjs',
  'scripts/manifests.mjs', 'scripts/mcp.mjs',
  'skills/bridge/SKILL.md', 'ui/bridge.html',
  'package.json', 'README.md', 'LICENSE', 'SECURITY.md', 'docs/PRIVACY.md', 'docs/PUBLISHING.md', 'docs/REFERENCE.md', 'docs/TERMS.md',
  'assets/bridge.svg', 'assets/bridge-dark.svg',
];
export const NATIVE_RUNTIME_FILES = ['config/plugin-source.json', 'config/mcp-source.json', ...COMMON_RUNTIME_FILES];
export const PORTABLE_RUNTIME_FILES = ['plugin.json', 'mcp.json', ...COMMON_RUNTIME_FILES];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const json = value => JSON.stringify(value, null, 2) + '\n';
export const LOCAL_CONFIG_ENV_VARS = [
  'CLAUDE_CONFIG_DIR',
  'MULTI_AGENT_BRIDGE_STATE_DIR',
  'MULTI_AGENT_BRIDGE_REGISTRY_DIR',
  'MULTI_AGENT_BRIDGE_CODEX_BIN',
  'MULTI_AGENT_BRIDGE_DAEMON',
  'CODEX_HOME',
  'MULTI_AGENT_BRIDGE_SSH_HOST',
  'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
  'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST',
  'MULTI_AGENT_BRIDGE_OPENCODE_URL',
  'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
  'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME',
  'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
  'MULTI_AGENT_BRIDGE_LOG',
];
const PINNED_CONFIG_ENV_VARS = ['MULTI_AGENT_BRIDGE_INSTALL_ROOT', 'MULTI_AGENT_BRIDGE_CLIENT'];
export const LEGACY_CODEX_ENV_VARS = [
  'CLAUDE_CODEX_BRIDGE_STATE_DIR', 'CODEX_CLAUDE_BRIDGE_STATE_DIR',
  'CLAUDE_CODEX_BRIDGE_REGISTRY_DIR', 'CODEX_CLAUDE_BRIDGE_REGISTRY_DIR',
  'CLAUDE_CODEX_BRIDGE_CODEX_BIN', 'CODEX_CLAUDE_BRIDGE_CODEX_BIN',
  'CLAUDE_CODEX_BRIDGE_DAEMON', 'CODEX_CLAUDE_BRIDGE_DAEMON',
  'CLAUDE_CODEX_BRIDGE_SSH_HOST', 'CODEX_CLAUDE_BRIDGE_SSH_HOST',
];
export const CODEX_CONTEXT_ENV_VARS = [
  'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_HOME', 'USERPROFILE', 'HOME', 'PATH', 'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR', 'MULTI_AGENT_BRIDGE_STATE_DIR', 'MULTI_AGENT_BRIDGE_REGISTRY_DIR',
  'MULTI_AGENT_BRIDGE_CODEX_BIN', 'MULTI_AGENT_BRIDGE_DAEMON', 'MULTI_AGENT_BRIDGE_SSH_HOST',
  'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST',
  'MULTI_AGENT_BRIDGE_OPENCODE_URL', 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
  'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', 'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
  'MULTI_AGENT_BRIDGE_LOG',
  ...LEGACY_CODEX_ENV_VARS,
];
export const CLAUDE_CONTEXT_ENV_VARS = ['CLAUDE_CODE_MESSAGING_SOCKET', ...LOCAL_CONFIG_ENV_VARS];
// Runtime-injected by Antigravity itself; never written as static values or forwarded in Claude/Codex manifests.
export const ANTIGRAVITY_CONTEXT_ENV_VARS = [
  'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_PROJECT_ID',
];
const BUNDLED_ASSET_PATHS = new Set(COMMON_RUNTIME_FILES.filter(name => name.startsWith('assets/')).map(name => `./${name}`));
const INTERFACE_ASSET_FIELDS = ['composerIcon', 'composerIconDark', 'logo', 'logoDark'];
const INTERFACE_TEXT_FIELDS = ['displayName', 'shortDescription', 'longDescription', 'developerName', 'category'];
const INTERFACE_LIST_FIELDS = ['capabilities', 'defaultPrompt'];
// These are publication metadata, not configurable destinations. An HTTPS scheme alone
// does not rule out private hosts, paths, or credentials in a URL.
const PUBLIC_AUTHOR_URL = 'https://github.com/KeeVeeG';
export const PUBLIC_REPOSITORY_URL = `${PUBLIC_AUTHOR_URL}/multi-agent-bridge`;
const PUBLIC_INTERFACE_URLS = {
  websiteURL: PUBLIC_REPOSITORY_URL,
  supportURL: `${PUBLIC_REPOSITORY_URL}/issues`,
  privacyPolicyURL: `${PUBLIC_REPOSITORY_URL}/blob/main/docs/PRIVACY.md`,
  termsOfServiceURL: `${PUBLIC_REPOSITORY_URL}/blob/main/docs/TERMS.md`,
};
const INTERFACE_FIELDS = new Set([...INTERFACE_ASSET_FIELDS, ...INTERFACE_TEXT_FIELDS,
  ...INTERFACE_LIST_FIELDS, ...Object.keys(PUBLIC_INTERFACE_URLS)]);

// A checkout may have private npm config, commands and registry URLs. Only
// public project links and the runtime fields belong in distributable copies.
export function runtimePackageJson({ name, version, author, license, description, engines }) {
  return {
    name, version,
    author: typeof author === 'string' ? author : undefined,
    license: typeof license === 'string' ? license : undefined,
    repository: { type: 'git', url: `git+${PUBLIC_REPOSITORY_URL}.git` },
    homepage: `${PUBLIC_REPOSITORY_URL}#readme`,
    bugs: { url: PUBLIC_INTERFACE_URLS.supportURL },
    private: true, type: 'module',
    description: typeof description === 'string' ? description : undefined,
    engines: typeof engines?.node === 'string' ? { node: engines.node } : undefined,
  };
}

function readBytes(rootDirectory, relative) {
  const filename = path.join(rootDirectory, relative);
  const actual = fs.realpathSync(filename);
  const rel = path.relative(rootDirectory, actual);
  if (!fs.lstatSync(filename).isFile() || !rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Manifest must be a regular file inside the source root: ${relative}`);
  }
  return fs.readFileSync(filename);
}

function read(directory, relative) {
  const bytes = readBytes(directory, relative);
  if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 in ${relative}.`);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error(`Leading UTF-8 BOM is not allowed in ${relative}.`);
  }
  const content = bytes.toString('utf8');
  let value;
  try { value = JSON.parse(content); }
  catch { throw new Error(`Invalid JSON in ${relative}.`); }
  // JSON.parse keeps the last value, but archives also ship original JSON bytes.
  // Walk only strings and object boundaries in the already valid document.
  const objects = [];
  for (const [token] of content.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = objects.at(-1);
      if (keys.has(key)) throw new Error('Duplicate JSON member in bridge metadata.');
      keys.add(key);
    }
  }
  return value;
}

// Validate the closed Agent Plugins 1.0 envelopes and this bridge's stdio entry.
// Canonical schemas: https://github.com/agentplugins/agent-plugins-spec/tree/main/schemas/1.0.0
export function validateCanonical(manifest, mcp) {
  const fields = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'];
  if (!object(manifest) || Object.keys(manifest).some(key => !fields.includes(key)) || manifest.$schema !== PLUGIN_SCHEMA ||
      manifest.name !== PLUGIN_NAME || !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(manifest.name) ||
      manifest.name.length > 64) throw new Error('Invalid canonical Agent Plugins manifest identity or schema.');
  for (const field of ['version', 'description', 'homepage', 'repository', 'license']) {
    if (manifest[field] !== undefined && typeof manifest[field] !== 'string') throw new Error(`plugin.json ${field} must be a string.`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) throw new Error('plugin.json requires a release version.');
  if (manifest.author !== undefined && (!object(manifest.author) || Object.entries(manifest.author)
    .some(([key, value]) => !['name', 'email', 'url'].includes(key) || typeof value !== 'string'))) throw new Error('Invalid plugin.json author.');
  if (manifest.keywords !== undefined && !stringArray(manifest.keywords)) throw new Error('Invalid plugin.json keywords.');
  validatePublicationMetadata(manifest);
  if (!object(mcp) || mcp.$schema !== MCP_SCHEMA || Object.keys(mcp).some(key => !['$schema', 'mcpServers'].includes(key)) ||
      !object(mcp.mcpServers) || Object.keys(mcp.mcpServers).length !== 1 || !object(mcp.mcpServers[PLUGIN_NAME])) {
    throw new Error('Invalid canonical mcp.json envelope or server name.');
  }
  const server = mcp.mcpServers[PLUGIN_NAME];
  if (Object.keys(server).some(key => !['type', 'command', 'args', 'env', 'cwd'].includes(key)) ||
      server.type !== 'stdio' || server.command !== 'node' || !isDeepStrictEqual(server.args, ['${PLUGIN_ROOT}/scripts/mcp.mjs']) ||
      server.cwd !== '${PLUGIN_ROOT}') throw new Error('This bridge requires the canonical portable Node stdio launch configuration.');
  if (server.env !== undefined && (!object(server.env) || Object.entries(server.env).some(([key, value]) =>
    ['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(key.toUpperCase()) || typeof value !== 'string'))) throw new Error('Invalid portable MCP environment.');
  return { manifest, mcp };
}

function validatePublicationMetadata(manifest) {
  const extensions = manifest.extensions;
  const codex = extensions?.['com.openai'];
  const face = codex?.interface;
  if (!object(extensions) || Object.keys(extensions).some(key => key !== 'com.openai') ||
      !object(codex) || Object.keys(codex).some(key => !['interface', 'hooks'].includes(key)) || !object(face)) {
    throw new Error('Unsupported metadata in extensions.com.openai.');
  }
  // Both clients discover hooks/hooks.json. Declare empty Codex hooks so only Claude loads its mod.
  if (!isDeepStrictEqual(codex.hooks, { hooks: {} })) {
    throw new Error('extensions.com.openai.hooks must declare empty Codex hooks.');
  }
  if (Object.keys(face).some(key => !INTERFACE_FIELDS.has(key))) throw new Error('Unsupported plugin.json interface field.');
  for (const field of INTERFACE_ASSET_FIELDS) {
    if (face[field] !== undefined && !BUNDLED_ASSET_PATHS.has(face[field])) {
      throw new Error(`plugin.json interface.${field} must reference a bundled relative asset.`);
    }
  }
  for (const field of INTERFACE_TEXT_FIELDS) {
    if (face[field] !== undefined && typeof face[field] !== 'string') throw new Error(`plugin.json interface.${field} must be a string.`);
  }
  for (const field of INTERFACE_LIST_FIELDS) {
    if (face[field] !== undefined && !stringArray(face[field])) throw new Error(`plugin.json interface.${field} must be an array of strings.`);
  }
  for (const [field, value, expected] of [
    ['homepage', manifest.homepage, PUBLIC_REPOSITORY_URL],
    ['repository', manifest.repository, PUBLIC_REPOSITORY_URL],
    ['author.url', manifest.author?.url, PUBLIC_AUTHOR_URL],
    ...Object.entries(PUBLIC_INTERFACE_URLS).map(([key, url]) => [`interface.${key}`, face[key], url]),
  ]) {
    if (value !== undefined && value !== expected) throw new Error(`plugin.json ${field} must use its approved public URL.`);
  }
}

export const LOG_CONFIG_PATTERN = /^(off|error|warn|info|debug)(,stderr)?$/i;

const PINNED_PATH_ENV_VARS = new Set([
  'MULTI_AGENT_BRIDGE_STATE_DIR',
  'MULTI_AGENT_BRIDGE_CODEX_BIN',
  'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN',
  'MULTI_AGENT_BRIDGE_OPENCODE_BIN',
  'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'MULTI_AGENT_BRIDGE_REGISTRY_DIR',
]);

function isAllowedPinnedEnvEntry(key, value) {
  if ((!LOCAL_CONFIG_ENV_VARS.includes(key) && !PINNED_CONFIG_ENV_VARS.includes(key)) ||
      typeof value !== 'string' || value.includes('${') || /[\r\n\0]/.test(value)) return false;
  if (key === 'MULTI_AGENT_BRIDGE_INSTALL_ROOT') return isLocalLaunchPath(value);
  if (PINNED_PATH_ENV_VARS.has(key) && value) return isLocalLaunchPath(value);
  if (key === 'MULTI_AGENT_BRIDGE_CLIENT') return value === 'antigravity' || value === 'opencode';
  if (key === 'MULTI_AGENT_BRIDGE_SSH_HOST' && value) {
    try { validateSshHostAlias(value); } catch { return false; }
  }
  if (key === 'MULTI_AGENT_BRIDGE_OPENCODE_URL' && value) {
    try { validateLoopbackUrl(value); } catch { return false; }
  }
  if (key === 'MULTI_AGENT_BRIDGE_LOG' && !LOG_CONFIG_PATTERN.test(value)) return false;
  if (key === 'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME' && value) {
    if (!value.trim() || value.includes(':')) return false;
  }
  return true;
}

function checkMcpEnvironment({ mcpServers }, allowConfiguredSource) {
  const entries = Object.entries(mcpServers[PLUGIN_NAME].env ?? {});
  if (!allowConfiguredSource && entries.length) {
    throw new Error('The release MCP environment must be empty. Configure the local install instead.');
  }
  if (entries.some(([key, value]) => !isAllowedPinnedEnvEntry(key, value))) {
    throw new Error('Invalid local MCP environment: only supported nonsecret bridge configuration may be supplied as literals.');
  }
}

/** Native launchers keep the context that portable v1 cannot express. Neither adapter
 * captures ambient values at generation time. Claude supports named env expansions,
 * not Codex's env_vars list; use empty fallbacks for optional configuration.
 */
export function compatibilityFiles(manifest, mcp) {
  validateCanonical(manifest, mcp);
  checkMcpEnvironment(mcp, true);
  const metadata = Object.fromEntries(['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords']
    .filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]]));
  const portable = mcp.mcpServers[PLUGIN_NAME];
  const projectedEnv = portable.env === undefined ? undefined : Object.fromEntries(
    Object.entries(portable.env).filter(([key]) => key !== 'MULTI_AGENT_BRIDGE_CLIENT'),
  );
  const codexEnv = projectedEnv === undefined || Object.keys(projectedEnv).length === 0 ? {} : { env: projectedEnv };
  const codexServer = { command: portable.command, cwd: './', args: ['./scripts/mcp.mjs'], ...codexEnv, env_vars: [...CODEX_CONTEXT_ENV_VARS] };
  // Claude runs this plugin from one fixed folder and keeps a plugin server running across /reload-plugins
  // while its configuration is unchanged. The version, with the installer's build stamp, makes every install
  // a new configuration, so a reload restarts the server on the new code.
  const claudeServer = { command: portable.command, args: ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs', `--plugin-version=${manifest.version}`],
    env: { ...Object.fromEntries(CLAUDE_CONTEXT_ENV_VARS.map(name => [name, '${' + name + ':-}'])), ...(projectedEnv ?? {}) } };
  return {
    '.codex-plugin/plugin.json': { ...metadata, skills: './skills/', mcpServers: { [PLUGIN_NAME]: codexServer },
      ...structuredClone(manifest.extensions['com.openai']) },
    '.claude-plugin/plugin.json': {
      ...metadata, skills: './skills/', mcpServers: { [PLUGIN_NAME]: claudeServer },
      userConfig: {
        receivePeerMessages: {
          type: 'boolean', title: 'Use bridge receiver for peer messages', default: true,
          description: 'Trust the bridge to submit incoming peer messages automatically. Explicit inbound restrictions still apply. Turn off to use Claude’s native inbox and its permission-mode checks.',
        },
      },
    },
  };
}

/** Native Antigravity plugin files auto-discovered under ~/.gemini/config/plugins/<name>/. */
export function antigravityPluginFiles(manifest, mcp, { stateDir, installRoot, envOverrides } = {}) {
  validateCanonical(manifest, mcp);
  checkMcpEnvironment(mcp, true);
  if (envOverrides !== undefined) {
    if (!object(envOverrides) || Object.entries(envOverrides).some(([key, value]) => !isAllowedPinnedEnvEntry(key, value))) {
      throw new Error('Invalid Antigravity MCP environment overrides: only supported nonsecret bridge configuration may be supplied as literals.');
    }
  }
  const portable = mcp.mcpServers[PLUGIN_NAME];
  const pinnedEnv = { ...(portable.env ?? {}), ...(envOverrides ?? {}) };
  if (stateDir !== undefined) {
    if (!isLocalLaunchPath(stateDir)) {
      throw new Error('Invalid Antigravity stateDir override.');
    }
    pinnedEnv.MULTI_AGENT_BRIDGE_STATE_DIR = stateDir;
  }
  if (installRoot !== undefined) {
    if (!isLocalLaunchPath(installRoot)) {
      throw new Error('Invalid Antigravity installRoot override.');
    }
    pinnedEnv.MULTI_AGENT_BRIDGE_INSTALL_ROOT = installRoot;
  }
  delete pinnedEnv.MULTI_AGENT_BRIDGE_CLIENT;
  const agManifest = {
    name: manifest.name,
    displayName: manifest.extensions?.['com.openai']?.interface?.displayName ?? 'Multi-Agent Bridge',
    version: manifest.version,
    description: manifest.description,
    ...(manifest.author !== undefined ? { author: manifest.author } : {}),
    ...(manifest.homepage !== undefined ? { homepage: manifest.homepage } : {}),
    ...(manifest.repository !== undefined ? { repository: manifest.repository } : {}),
    logo: 'assets/bridge.svg',
  };
  return {
    'plugin.json': agManifest,
    'mcp_config.json': {
      mcpServers: {
        [PLUGIN_NAME]: {
          command: portable.command,
          args: ['${PLUGIN_ROOT}/scripts/mcp.mjs'],
          env: {
            MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
            ...pinnedEnv,
          },
        },
      },
    },
    'hooks.json': {
      'multi-agent-bridge-caller': {
        SessionStart: [
          { type: 'command', command: 'node ./hooks/antigravity-caller.mjs', timeout: 10 },
        ],
        PreInvocation: [
          { type: 'command', command: 'node ./hooks/antigravity-caller.mjs', timeout: 10 },
        ],
        PreToolUse: [
          {
            matcher: 'call_mcp_tool',
            hooks: [
              { type: 'command', command: 'node ./hooks/antigravity-caller.mjs --event=PreToolUse', timeout: 10 },
            ],
          },
        ],
      },
    },
  };
}

function isLocalLaunchPath(value) {
  return typeof value === 'string' && !value.includes('${') && !/[\r\n\0]/.test(value) &&
    (/^[A-Za-z]:[\\/]/.test(value) || /^\/(?![\\/])/.test(value));
}

function launchPath(value) {
  return value.startsWith('/') ? value : value.replace(/\\/g, '/');
}

/** Optional Antigravity sidecar definition placed in ~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json. */
export function antigravitySidecarConfig({ installRoot } = {}) {
  if (!isLocalLaunchPath(installRoot)) {
    throw new Error('antigravitySidecarConfig requires a local absolute installRoot path.');
  }
  const posixInstallRoot = launchPath(installRoot).replace(/\/+$/, '');
  return {
    command: 'node',
    args: [`${posixInstallRoot}/scripts/antigravity-host.mjs`],
    restart_policy: 'on-failure',
    display_name: 'Multi-Agent Bridge Host',
    description: 'Keeps a local authenticated loopback host proxy running so Claude Code, Codex, and OpenCode can list and message live Antigravity conversations.',
  };
}

/** OpenCode v2.5+ mcp.servers["multi-agent-bridge"] entry. Never accepts secrets or template expansions. */
export function opencodeMcpServerEntry({ mcpScriptPath, env } = {}) {
  if (!isLocalLaunchPath(mcpScriptPath)) {
    throw new Error('opencodeMcpServerEntry requires a local absolute mcpScriptPath.');
  }
  if (env !== undefined) {
    if (!object(env) || Object.entries(env).some(([key, value]) => !isAllowedPinnedEnvEntry(key, value))) {
      throw new Error('Invalid OpenCode MCP environment: only supported nonsecret bridge configuration may be supplied as literals.');
    }
  }
  const pinnedEnv = { ...(env ?? {}) };
  delete pinnedEnv.MULTI_AGENT_BRIDGE_CLIENT;
  return {
    type: 'local',
    command: ['node', launchPath(mcpScriptPath)],
    environment: {
      MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
      ...pinnedEnv,
    },
    codemode: false,
    protocol: 'legacy',
  };
}

function readCanonicalBundle(sourceRoot, allowConfiguredSource = false) {
  const source = fs.realpathSync(sourceRoot);
  if (fs.lstatSync(path.join(source, '.mcp.json'), { throwIfNoEntry: false })) {
    throw new Error('The bridge source must not include a root .mcp.json; Claude MCP is declared in the plugin manifest.');
  }
  const native = !fs.existsSync(path.join(source, 'plugin.json'));
  const manifestPath = native ? 'config/plugin-source.json' : 'plugin.json';
  const mcpPath = native ? 'config/mcp-source.json' : 'mcp.json';
  const bundle = validateCanonical(read(source, manifestPath), read(source, mcpPath));
  checkMcpEnvironment(bundle.mcp, allowConfiguredSource);
  return { source, native, ...bundle, packageJson: read(source, 'package.json') };
}

export function checkManifests(sourceRoot = root, { checkNative = true, allowConfiguredSource = false } = {}) {
  const bundle = readCanonicalBundle(sourceRoot, allowConfiguredSource);
  if (bundle.packageJson.name !== PACKAGE_NAME || bundle.packageJson.version !== bundle.manifest.version) {
    throw new Error('package.json name or version differs from the product package name or canonical plugin version.');
  }
  const { env, ...launch } = bundle.mcp.mcpServers[PLUGIN_NAME];
  const files = compatibilityFiles(bundle.manifest, bundle.mcp);
  // A private canonical override need not be written into checkout files before a local install.
  const cleanFiles = allowConfiguredSource && env && compatibilityFiles(bundle.manifest, {
    ...bundle.mcp, mcpServers: { [PLUGIN_NAME]: launch },
  });
  const currentFiles = Object.fromEntries(Object.keys(files).map(relative => [relative, read(bundle.source, relative)]));
  if (!isDeepStrictEqual(currentFiles, cleanFiles)) {
    const mismatch = Object.keys(files).find(relative => !isDeepStrictEqual(currentFiles[relative], files[relative]));
    if (mismatch) throw new Error(`${mismatch} differs from the canonical plugin.json/mcp.json.`);
  }
  const checked = { ...bundle, files };
  if (checkNative && !bundle.native) checkNativeDeployment(checked);
  return checked;
}

export function nativeBundleEntries(bundle) {
  checkMcpEnvironment(bundle.mcp, false);
  return [
    { name: 'config/plugin-source.json', data: Buffer.from(json(bundle.manifest)) },
    { name: 'config/mcp-source.json', data: Buffer.from(json(bundle.mcp)) },
    ...COMMON_RUNTIME_FILES.map(name => ({ name, data: name === 'package.json'
      ? Buffer.from(json(runtimePackageJson(bundle.packageJson))) : readBytes(bundle.source, name) })),
  ].sort((left, right) => left.name.localeCompare(right.name, 'en'));
}

export function assertGeneratedTarget(filename, { directory = false } = {}) {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat && (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new Error('Refusing to overwrite a linked or unexpected generated output.');
  }
}

function nativeDestination(source) {
  const destination = path.join(source, NATIVE_DIRECTORY);
  assertGeneratedTarget(path.dirname(destination), { directory: true });
  assertGeneratedTarget(destination, { directory: true });
  return destination;
}

function fileList(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) throw new Error('Generated native deployment contains a link.');
    if (item.isDirectory()) return fileList(path.join(directory, item.name), name);
    if (!item.isFile()) throw new Error('Invalid generated native entry.');
    return [name];
  }).sort();
}

function checkNativeDeployment(bundle) {
  const destination = nativeDestination(bundle.source);
  const expected = nativeBundleEntries(bundle);
  if (!fs.existsSync(destination) || !isDeepStrictEqual(fileList(destination), expected.map(entry => entry.name).sort())) {
    throw new Error('Generated compatibility/native file list differs from the native runtime allowlist. Run npm run manifests:sync.');
  }
  for (const entry of expected) {
    if (!readBytes(destination, entry.name).equals(entry.data)) {
      throw new Error(`Generated compatibility/native/${entry.name} differs from its canonical source. Run npm run manifests:sync.`);
    }
  }
}

function validateNativeDeploymentTargets(source, expectedNames = NATIVE_RUNTIME_FILES) {
  const destination = nativeDestination(source);
  const expectedSet = new Set(expectedNames);
  if (fs.existsSync(destination)) {
    const extra = fileList(destination).filter(name => !expectedSet.has(name));
    if (extra.length) throw new Error('Refusing to remove unexpected generated native files.');
  }
  for (const name of expectedNames) {
    const parts = name.split('/').slice(0, -1);
    let current = destination;
    let missingAncestor = false;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) { missingAncestor = true; break; }
      if (stat.isSymbolicLink()) throw new Error('Refusing to write through a linked generated native directory.');
      if (!stat.isDirectory()) throw new Error('Refusing to overwrite a linked or unexpected generated output.');
    }
    if (!missingAncestor) assertGeneratedTarget(path.join(destination, name));
  }
  return destination;
}

function writeAtomicWithRetry(target, data) {
  const temporary = `${target}.tmp-${randomUUID()}`;
  let existedBefore = false;
  try {
    try {
      fs.writeFileSync(temporary, data, { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') existedBefore = true;
      throw error;
    }
    const until = performance.now() + 1000;
    for (;;) {
      try {
        assertGeneratedTarget(target);
        fs.renameSync(temporary, target);
        return;
      } catch (error) {
        if (!waitForSharingRetry(error, until)) throw error;
      }
    }
  } finally {
    if (!existedBefore) {
      const until = performance.now() + 500;
      for (;;) {
        try {
          fs.unlinkSync(temporary);
          break;
        } catch (error) {
          if (error.code === 'ENOENT' || !waitForSharingRetry(error, until)) break;
        }
      }
    }
  }
}

function syncNativeDeployment(bundle) {
  const expected = nativeBundleEntries(bundle);
  const destination = validateNativeDeploymentTargets(bundle.source, expected.map(entry => entry.name));
  for (const entry of expected) {
    const target = path.join(destination, entry.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    assertGeneratedTarget(target);
    writeAtomicWithRetry(target, entry.data);
  }
}

function refuseNativeEnvLiterals(source, relative, expected) {
  if (!fs.lstatSync(path.join(source, relative), { throwIfNoEntry: false })) return;
  const current = read(source, relative);
  for (const [name, server] of Object.entries(current.mcpServers ?? {})) {
    if (server?.env === undefined) continue;
    const expectedEnv = expected.mcpServers[name]?.env ?? {};
    if (!object(server.env) || Object.entries(server.env).some(([key, value]) =>
      !Object.hasOwn(expectedEnv, key) || expectedEnv[key] !== value)) {
      throw new Error(`The release MCP environment in ${relative} contains a local override.`);
    }
  }
}

export function syncManifests(sourceRoot = root) {
  const bundle = readCanonicalBundle(sourceRoot);
  const files = compatibilityFiles(bundle.manifest, bundle.mcp);
  assertGeneratedTarget(path.join(bundle.source, 'package.json'));
  if (!bundle.native) validateNativeDeploymentTargets(bundle.source);
  for (const [relative, expected] of Object.entries(files)) {
    const target = path.join(bundle.source, relative);
    // Missing adapters skip the read below. Check their directories before creating files.
    assertGeneratedTarget(path.dirname(target), { directory: true });
    assertGeneratedTarget(target);
    refuseNativeEnvLiterals(bundle.source, relative, expected);
    if (!bundle.native) refuseNativeEnvLiterals(bundle.source, `${NATIVE_DIRECTORY}/${relative}`, expected);
  }
  if (!bundle.native) {
    refuseNativeEnvLiterals(bundle.source, `${NATIVE_DIRECTORY}/config/mcp-source.json`, bundle.mcp);
    const generated = new Set(['package.json', ...Object.keys(files)]);
    for (const name of COMMON_RUNTIME_FILES) {
      if (!generated.has(name)) readBytes(bundle.source, name);
    }
  }
  for (const [relative, value] of Object.entries(files)) {
    const target = path.join(bundle.source, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeAtomicWithRetry(target, json(value));
  }
  // The mirror is generated from the package metadata this pass writes, so one sync after a version bump aligns it.
  const packageJson = { ...bundle.packageJson, name: PACKAGE_NAME, version: bundle.manifest.version };
  writeAtomicWithRetry(path.join(bundle.source, 'package.json'), json(packageJson));
  if (!bundle.native) syncNativeDeployment({ ...bundle, packageJson });
  return checkManifests(bundle.source);
}

if (isMainModule(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !['--check', '--sync'].includes(args[0])) throw new Error('Usage: node scripts/manifests.mjs --check | --sync');
    const result = args[0] === '--sync' ? syncManifests() : checkManifests();
    console.log(`${result.manifest.name} ${result.manifest.version}: canonical and compatibility manifests are aligned.`);
  } catch (error) { console.error(error.code ? 'Could not read or update bridge metadata.' : error.message); process.exitCode = 1; }
}
