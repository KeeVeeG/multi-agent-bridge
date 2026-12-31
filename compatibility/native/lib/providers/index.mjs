// Central provider registry for Claude Code, Codex, Antigravity, OpenCode, and DeepSeek Harness.

import { claudeProvider } from './claude/index.mjs';
import { codexProvider } from './codex/index.mjs';
import { antigravityProvider } from './antigravity/index.mjs';
import { dshProvider } from './dsh/index.mjs';
import { opencodeProvider } from './opencode/index.mjs';

export const PROVIDERS = Object.freeze(Object.assign(Object.create(null), {
  claude: claudeProvider,
  codex: codexProvider,
  antigravity: antigravityProvider,
  opencode: opencodeProvider,
  dsh: dshProvider,
}));

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));
export const DEFAULT_PANEL_APP = 'claude';
export const PEER_PROVIDER_IDS = Object.freeze(PROVIDER_IDS.filter(id => id !== 'codex' && Boolean(PROVIDERS[id].panel)));
export const PEER_DIRECTIONS = Object.freeze(PEER_PROVIDER_IDS.map(id => PROVIDERS[id].direction));
export const ALL_DIRECTIONS = Object.freeze(PROVIDER_IDS.map(id => PROVIDERS[id].direction));
export const ISSUE_SOURCES = Object.freeze(PROVIDER_IDS.flatMap(id => PROVIDERS[id].issueSources ?? [id]));

export function getProvider(app) {
  return typeof app === 'string' && Object.hasOwn(PROVIDERS, app) ? PROVIDERS[app] : null;
}

export function getPeerProvider(app) {
  return typeof app === 'string' && PEER_PROVIDER_IDS.includes(app) ? PROVIDERS[app] : null;
}

export function providerByDirection(direction) {
  if (typeof direction !== 'string') return null;
  for (const id of PROVIDER_IDS) {
    if (PROVIDERS[id].direction === direction) return PROVIDERS[id];
  }
  return null;
}

export function providerByLedgerThread(threadId) {
  if (typeof threadId !== 'string') return null;
  for (const id of PEER_PROVIDER_IDS) {
    const prefix = PROVIDERS[id].ledgerPrefix;
    if (typeof prefix === 'string' && prefix && threadId.startsWith(prefix)) {
      return { provider: PROVIDERS[id], peerId: threadId.slice(prefix.length) };
    }
  }
  return null;
}

export function panelProviderDescriptors({ publicOnly = false } = {}) {
  return PEER_PROVIDER_IDS.map(id => {
    const provider = PROVIDERS[id];
    const base = {
      id: provider.id,
      display_name: provider.displayName,
      short_name: provider.panel.shortName,
      direction: provider.direction,
      accent: provider.panel.accent,
      ...(provider.panel.paginatesLive ? { paginates_live: true } : {}),
    };
    if (publicOnly) return base;
    return {
      ...base,
      ...(provider.panel.entrypointLabels ? { entrypoint_labels: { ...provider.panel.entrypointLabels } } : {}),
      ...(provider.panel.handoffTooltip ? { handoff_tooltip: provider.panel.handoffTooltip } : {}),
      ...(provider.panel.reasonOverrides
        ? { reason_overrides: Object.fromEntries(Object.entries(provider.panel.reasonOverrides).map(([k, v]) => [k, [...v]])) }
        : {}),
    };
  });
}

export { claudeProvider, codexProvider, antigravityProvider, opencodeProvider, dshProvider };
