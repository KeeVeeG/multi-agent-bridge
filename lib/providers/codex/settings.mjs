import os from 'node:os';
import path from 'node:path';
import { readEnv } from './binary.mjs';

export function codexHome({ env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = readEnv(env, 'CODEX_HOME', { caseInsensitive: platform === 'win32' });
  const configured = typeof raw === 'string' && raw.trim();
  return path.resolve(configured || path.join(homeDir, '.codex'));
}
