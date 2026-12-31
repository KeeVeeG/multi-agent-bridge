#!/usr/bin/env node
// Build an opt-in local DSH bundle. Activation belongs to the user's DSH
// profile: staging must not patch profiles, install dependencies, or run DSH.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/entry-point.mjs';
import { COMMON_RUNTIME_FILES } from './manifests.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const name = '@local/multi-agent-bridge';

export function stageDshBundle(destination) {
  if (!destination?.trim()) throw new Error('Specify a new local directory for the DSH bundle.');
  const out = path.resolve(destination);
  const manifest = ['plugin.json', 'config/plugin-source.json'].find(p => fs.existsSync(path.join(root, p)));
  if (!manifest) throw new Error('Cannot find the bridge manifest.');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
  const files = COMMON_RUNTIME_FILES.filter(f => f.startsWith('lib/') || [
    'scripts/mcp.mjs', 'assets/bridge.svg', 'ui/bridge.html', 'LICENSE',
  ].includes(f));
  // Refuse an existing directory, including links. Never replace user files.
  fs.mkdirSync(out, { mode: 0o700 });
  for (const file of [...files, manifest]) {
    const target = path.join(out, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target, fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(path.join(out, 'cordis.patch.yml'),
    `- insert:\n    - id: multi-agent-bridge\n      name: '${name}'\n      config: {}\n`, { flag: 'wx' });
  const pkg = {
    name, version, type: 'module', private: true, license: 'MIT',
    description: 'Local Multi-Agent Bridge tools for live DeepSeek Harness Web sessions.',
    engines: { dsh: '^0.4.0-rc.1' },
    peerDependencies: { '@deepseek-ai/dsh-llm': '^0.4.0-rc.1', '@deepseek-ai/dsh-tools': '^0.4.0-rc.1' },
    peerDependenciesMeta: {
      '@deepseek-ai/dsh-llm': { optional: true }, '@deepseek-ai/dsh-tools': { optional: true },
    },
    exports: { '.': './lib/providers/dsh/plugin.mjs', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  };
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', { flag: 'wx' });
  return out;
}

if (isMainModule(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/install-dsh.mjs <new-directory>');
  console.log('Staged local DSH bundle:', stageDshBundle(process.argv[2]));
  console.log('Review and enable the local bundle in the DSH Web profile. No profile was changed.');
}
