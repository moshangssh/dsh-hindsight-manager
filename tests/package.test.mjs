import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { hostModule } from './host-modules.mjs';

const run = promisify(execFile);

test('packed bundle and native local links activate with the DSH session API', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const temp = mkdtempSync(join(tmpdir(), 'dsh-package-test-'));
  try {
    await run('npm', ['--cache', join(temp, 'npm-cache'), 'pack', '--ignore-scripts', '--silent', '--pack-destination', temp], {
      cwd: root, encoding: 'utf8',
    });
    const archives = readdirSync(temp).filter((file) => file.endsWith('.tgz'));
    assert.equal(archives.length, 1);
    await run('tar', ['-xzf', join(temp, archives[0]), '-C', temp]);
    const packed = join(temp, 'package');
    const manifest = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8'));
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
    assert.equal(manifest.version, '0.7.2');
    assert.equal(manifest.engines.dsh, '0.2.2-rc.1');
    assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-session'], manifest.engines.dsh);
    assert.equal(manifest.devDependencies['@deepseek-ai/dsh-session'], manifest.engines.dsh);
    assert.equal(existsSync(join(packed, 'node_modules')), false);
    assert.equal(existsSync(join(packed, 'vendor')), false);
    assert.equal(manifest.exports['./runtime'], undefined);
    assert.equal(manifest.dependencies?.['@vectorize-io/hindsight-coding-agents'], undefined);
    assert.ok(existsSync(join(packed, 'manager.config.json')));
    assert.ok(existsSync(join(packed, 'activity.js')));
    assert.ok(existsSync(join(packed, 'activity.config.json')));
    assert.ok(existsSync(join(packed, 'development.config.json')));
    assert.ok(existsSync(join(packed, 'scripts/prepare-dev.mjs')));
    assert.equal(existsSync(join(packed, 'runtime-patches')), false, 'manager-only delivery must not ship official package patches');
    assert.ok(existsSync(join(packed, 'auto-recall.js')));
    assert.ok(existsSync(join(packed, 'workspace-config.js')));
    assert.equal(manifest.scripts['test:runtime'], 'node scripts/test-runtime.mjs');
    assert.ok(existsSync(join(packed, 'scripts/test-runtime.mjs')));
    assert.ok(existsSync(join(packed, 'tests/runtime/settings.test.mjs')));
    assert.ok(existsSync(join(packed, 'tests/runtime/observations.test.mjs')));
    assert.ok(existsSync(join(packed, 'tests/runtime/evaluation.test.mjs')));
    assert.ok(existsSync(join(packed, 'tests/host-modules.mjs')));
    assert.ok(existsSync(join(packed, 'tests/fixtures/api-contract-1.2.3.json')));
    for (const file of ['hindsight-evaluation.config.json', 'scripts/evaluate-hindsight.mjs',
      'scripts/evaluate-hindsight-worker.mjs', 'docs/hindsight-read-contracts.md', 'docs/hindsight-evaluation.md']) {
      assert.ok(existsSync(join(packed, file)), `${file} must be available in the offline package`);
    }
    const evaluation = await run(process.execPath, ['scripts/evaluate-hindsight.mjs', '--plan'], { cwd: packed, encoding: 'utf8' });
    const plan = JSON.parse(evaluation.stdout);
    assert.equal(plan.ready, false, 'an unprepared package does not claim a real experiment can run');
    assert.ok(plan.missing.some((item) => item.startsWith('tasks:')));
    assert.equal(existsSync(join(packed, 'dsh-enhancement.json')), false, 'the declaration belongs to the patched official package');
    await assert.rejects(run(process.execPath, ['scripts/test-runtime.mjs'], {
      cwd: packed, encoding: 'utf8',
    }), (error) => error.code === 1 && /Usage: npm run test:runtime/.test(error.stderr));
    const plugin = await import(pathToFileURL(join(packed, 'index.js')));
    assert.equal(typeof plugin.apply, 'function');
    assert.deepEqual(plugin.inject, [], 'headless observation does not require optional Web services');

    const executable = process.env.PATH.split(delimiter).map((path) => join(path, 'dsh')).find(existsSync);
    assert.ok(executable, 'Install DSH to verify its actual bundle loader');
    const installation = dirname(dirname(realpathSync(executable)));
    const { loadProfileDirectory, generateConfigSchema, initProfile } = await import(pathToFileURL(
      join(installation, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'),
    ));
    const profileDir = join(temp, 'profiles', 'test');
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true });
    symlinkSync(packed, join(profileDir, 'node_modules', manifest.name));
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'test-profile', private: true,
      dependencies: { [manifest.name]: `link:${packed}` },
      dsh: { profile: { bundles: [manifest.name] } },
    }));
    const anchor = join(installation, 'package.json');
    const profile = loadProfileDirectory('test', profileDir, anchor, { userLayer: false });
    assert.deepEqual(profile.skippedBundles, []);
    const schema = await generateConfigSchema(profile, profile.layers.map((layer) => layer.patches), anchor);
    assert.equal(schema['x-cordis'].complete, true);
    assert.deepEqual(schema['x-cordis'].diagnostics, []);
    assert.equal(schema['x-cordis'].entries[0].name, manifest.name);

    // Register a clean checkout through DSH's native local-package installation.
    const checkout = join(temp, 'checkout');
    cpSync(packed, checkout, { recursive: true });
    const developmentDir = join(temp, 'profiles', 'development');
    initProfile(developmentDir, []);
    const { runPluginCommand } = await hostModule('@deepseek-ai/dsh-plugin-manager/operations');
    const linked = await runPluginCommand({ profile: 'development', dir: developmentDir, installAnchor: anchor, cwd: checkout, home: temp },
      ['add', 'link:.', '--offline', '--store-dir', join(temp, 'store'), '--cache-dir', join(temp, 'cache')],
      { execution: 'service', outputBytes: 16384 });
    assert.equal(linked.exitCode, 0, linked.output);
    assert.equal(realpathSync(join(developmentDir, 'node_modules', manifest.name)), realpathSync(checkout));
    assert.equal(existsSync(join(checkout, 'node_modules')), false, 'the host supplies the declared peer API');
    const developmentProfile = loadProfileDirectory('test', developmentDir, anchor, { userLayer: false });
    assert.deepEqual(developmentProfile.skippedBundles, []);
    const developmentSchema = await generateConfigSchema(developmentProfile, developmentProfile.layers.map((layer) => layer.patches), anchor);
    assert.equal(developmentSchema['x-cordis'].complete, true);
    assert.deepEqual(developmentSchema['x-cordis'].diagnostics, []);
    assert.equal(developmentSchema['x-cordis'].entries[0].name, manifest.name);
    const { ClientModuleRegistry } = await import(pathToFileURL(
      join(installation, 'node_modules/@deepseek-ai/dsh-client-modules/lib/index.js'),
    ));
    const registry = { ctx: { loader: {} }, locatePkgJson: ClientModuleRegistry.prototype.locatePkgJson,
      nearestPackage: ClientModuleRegistry.prototype.nearestPackage };
    const localClient = ClientModuleRegistry.prototype.resolveMeta.call(registry, manifest.name, pathToFileURL(join(developmentDir, 'package.json')).href);
    assert.equal(localClient.meta.clientPath, join(checkout, 'client.js'));

    // Use a fresh process with DSH's resolver, not the tests' module-resolution hooks.
    const activationCode = `
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';
      import { dirname } from 'node:path';
      import { hostModule } from './tests/host-modules.mjs';
      const [profileDir, installAnchor] = process.argv.slice(2);
      const { Context } = await hostModule('@deepseek-ai/cordis');
      const { PluginPackages, createRuntimeResolution, loadProfileDirectory } = await hostModule('@deepseek-ai/dsh-app-boot');
      const profile = loadProfileDirectory('dsh', profileDir, installAnchor, { userLayer: false });
      const resolution = await createRuntimeResolution({ profile, installAnchor, home: dirname(dirname(profileDir)) });
      const ctx = new Context();
      const host = await ctx.plugin(PluginPackages, { resolution });
      try {
        ctx.provide('agents', {});
        ctx.provide('tools', {});
        ctx.provide('webServer', { register() { return () => {}; } });
        ctx.provide('connection', { requestRejection() {} });
        const manager = await import('./index.js');
        const plugin = await ctx.plugin(manager);
        try {
          const { Session } = await hostModule('@deepseek-ai/dsh-session');
          const session = Session.create('local-development-activation');
          session.append('turn/start', { turn: 1 });
          await ctx.waterfall('tools/execute', { name: 'hindsight_read_page', agent: { session } }, async () => 'memory');
          const records = session.snapshotEvents().filter((event) => event.type === 'plugin:dsh-hindsight-manager/activity');
          assert.equal(records.length, 3);
          assert.equal(records.at(-1).data.operation.status, 'completed');
          assert.ok(records.every((event) => event.ignorable));
          writeFileSync('activation-records.json', JSON.stringify(records));
        } finally { await plugin.dispose(); }
      } finally { await host.dispose(); }
    `;
    const activationPath = join(checkout, 'verify-activation.mjs');
    writeFileSync(activationPath, activationCode);
    const activationArgs = [activationPath, developmentDir, anchor];
    await run(process.execPath, activationArgs, { cwd: checkout, encoding: 'utf8' });
    const records = JSON.parse(readFileSync(join(checkout, 'activation-records.json'), 'utf8'));
    assert.equal(records.length, 3);
    assert.equal(records.at(-1).data.operation.status, 'completed');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
