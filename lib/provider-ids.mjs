// Zero-dependency provider identity constants shared by storage and provider registries.

export const KNOWN_PROVIDER_IDS = Object.freeze(['claude', 'codex', 'antigravity', 'opencode', 'dsh']);
export const KNOWN_DIRECTIONS = Object.freeze(KNOWN_PROVIDER_IDS.map(id => `to_${id}`));
