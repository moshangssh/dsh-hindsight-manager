import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostAnchor, hostModule } from '../tests/host-modules.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const development = JSON.parse(readFileSync(new URL('../development.config.json', import.meta.url), 'utf8'));
const manager = JSON.parse(readFileSync(new URL('../manager.config.json', import.meta.url), 'utf8'));
const [boot, { PROFILE_TEMPLATES }, { runPluginCommand }] = await Promise.all([
  hostModule('@deepseek-ai/dsh-app-boot'),
  hostModule('@deepseek-ai/dsh-official-bundles'),
  hostModule('@deepseek-ai/dsh-plugin-manager/operations'),
]);
const profileDir = boot.resolveProfileDir(development.profile);
const officialName = manager.officialPackage.name;
const officialSource = join(boot.resolveProfileDir(development.sourceProfile), 'node_modules', officialName);
const officialTarget = join(profileDir, 'vendor', officialName);

mkdirSync(profileDir);
boot.initProfile(profileDir, PROFILE_TEMPLATES[development.template].bundles);
cpSync(officialSource, officialTarget, { recursive: true });
writeFileSync(join(profileDir, 'cordis.patch.yml'),
  `- id: hindsight-manager\n  config:\n    officialPackagePath: ${JSON.stringify(officialTarget)}\n`);
const result = await runPluginCommand({ profile: development.profile, dir: profileDir, installAnchor: hostAnchor, cwd: root },
  ['add', `link:${root}`, `link:${officialTarget}`, '--offline'],
  { execution: 'cli', outputBytes: 16384 });
assert.equal(result.exitCode, 0, result.output);
console.log(`Development profile ready. Start with: dsh --profile ${development.profile}`);
