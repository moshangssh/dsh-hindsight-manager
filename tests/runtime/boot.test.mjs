import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { memoryTransport, memoryOrigin } from './fixture.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runDshTask } from '../../scripts/evaluate-hindsight-worker.mjs';
import { runCommand, trialNativeConfig } from '../../scripts/evaluate-hindsight.mjs';
import { hostAnchor, hostUrl } from '../host-modules.mjs';

// Real boot, LLM service and AgentLoop with original bundle; only external model and HTTP are simulated.
export async function registerBootEvaluationTests(officialPackagePath) {
  await test('evaluation boots real DSH with original plugin and manager, including additional-session usage', { timeout: 20000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-evaluation-test-'));
    // Keep the shipped executable intact but omit installation assets: the real
    // session-start hook otherwise syncs its companion skill into the user's home.
    const isolatedPackage = join(directory, 'official');
    mkdirSync(join(isolatedPackage, 'dist'), { recursive: true });
    for (const file of ['dist/dsh.js', 'package.json']) cpSync(join(officialPackagePath, file), join(isolatedPackage, file));
    const workspace = join(directory, 'workspace');
    mkdirSync(workspace);
    const configPath = join(directory, 'coding-agent.json');
    const settings = {
      serverMode: 'self-hosted', apiUrl: memoryOrigin, bankId: 'evaluation-bank',
      autoInject: 'recall', retainSessions: false, autoSeed: false,
      autoUpdate: false, manageBankConfig: false, codebaseSurvey: false, dynamicBankId: false, optInOnly: false, injectTimeoutMs: 7000,
      recallOptions: { types: ['world'], budget: 'low', max_tokens: 2000 },
    };
    writeFileSync(configPath, JSON.stringify(trialNativeConfig({
      harnesses: { dsh: { autoSeed: true, manageBankConfig: true, retainSessions: true } },
      banks: { 'evaluation-bank': { manageBankConfig: true } },
      paths: { [workspace]: { bank: 'wrong-bank', autoSeed: true } },
    }, settings)));
    const previous = new Map(Object.keys(process.env).filter((key) => key.startsWith('HINDSIGHT_')).map((key) => [key, process.env[key]]));
    for (const key of previous.keys()) delete process.env[key];
    // Test-only transport/config isolation, matching the existing host suite.
    Object.assign(process.env, { HINDSIGHT_CONFIG: configPath, HINDSIGHT_LOG_FILE: join(directory, 'plugin.log'), HINDSIGHT_DIAG_FILE: join(directory, 'diagnostics.jsonl'), HINDSIGHT_USAGE_FILE: join(directory, 'usage.jsonl') });
    const requests = [];
    const transport = await memoryTransport((request) => {
      requests.push(request);
      if (request.path.endsWith('/pages/tree')) return { roots: [] };
      if (request.path.endsWith('/memories/recall')) return { results: [{ id: 'known-fact', text: 'Use the documented release name.' }] };
      throw new Error(`Unexpected memory request: ${request.path}`);
    });
    const sessionUrl = hostUrl('@deepseek-ai/dsh-session');
    const resolver = registerHooks({ resolve(name, context, next) {
      return name === '@deepseek-ai/dsh-session' ? { url: sessionUrl, shortCircuit: true } : next(name, context);
    } });
    t.after(async () => {
      await transport.dispose(); resolver.deregister();
      for (const key of Object.keys(process.env).filter((name) => name.startsWith('HINDSIGHT_'))) delete process.env[key];
      for (const [key, value] of previous) process.env[key] = value;
      rmSync(directory, { recursive: true, force: true });
      assert.deepEqual(transport.errors, []);
    });
    const modelPath = join(directory, 'model.mjs');
    writeFileSync(modelPath, `import { LlmAdapter } from ${JSON.stringify(hostUrl('@deepseek-ai/dsh-llm'))};
export const inject = ['llm', 'agentLoop'];
export function apply(ctx, config) {
  class Model extends LlmAdapter {
    async *stream(request) {
      if (config.failModel) throw new Error('snapshot-model-failure');
      if (config.extraSession && !request.sessionId.startsWith('aux-')) {
        const extra = await ctx.agentLoop.create('aux-' + request.sessionId, { provider: 'evaluation-test', model: 'fixture' }, { cwd: ${JSON.stringify(workspace)} });
        extra.followup({ id: 'aux-input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Auxiliary question' }] });
        await extra.whenIdle();
      }
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'The documented release name.' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'The documented release name.' } };
      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 5, totalTokens: 18, cacheReadTokens: 2 } };
      yield { type: 'finish', reason: 'stop' };
    }
  }
  ctx.llm.registerAdapter(['evaluation-test'], new Model());
}
`);
    const plugins = ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-llm', 'dsh-agent-loop'];
    const entries = plugins.map((name) => ({ id: name, name: hostUrl(`@deepseek-ai/${name}`), ...(name === 'dsh-agent-loop' ? { config: { agents: [], maxParallelToolCalls: 1 } } : {}) }));
    entries.push({ id: 'test-model', name: pathToFileURL(modelPath).href, config: { extraSession: false } });
    entries.push({ id: 'manager', name: new URL('../../index.js', import.meta.url).href, config: { configPath, officialPackagePath: isolatedPackage } });
    entries.push({ id: 'hindsight', name: pathToFileURL(join(isolatedPackage, 'dist/dsh.js')).href });
    const cordisConfigPath = join(directory, 'cordis.json');
    writeFileSync(cordisConfigPath, JSON.stringify(entries));
    const snapshots = [];
    const checkpoint = (snapshot) => snapshots.push(structuredClone(snapshot));
    const result = await runDshTask({ runtime: { hostPackageJson: hostAnchor, cordisConfigPath }, model: { provider: 'evaluation-test', model: 'fixture' }, workspace, settings, task: { prompt: 'What release name did we choose?' }, timeoutMs: 10000 }, checkpoint);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.phase, 'finished');
    assert.equal(snapshots[0].phase, 'booting');
    const committed = snapshots.find((snapshot) => snapshot.metrics?.usageByStep.length);
    assert.equal(committed.phase, 'running');
    assert.equal(committed.metrics.mainSessionUsageTotals.inputTokens, 11);
    assert.equal(committed.metrics.usageTotals, null);
    assert.equal(snapshots.at(-1).phase, 'finished');
    assert.equal(result.configurationEvidence.checked[0].target.bankId, 'evaluation-bank');
    assert.equal(result.metrics.recalls[0].status, 'completed');
    assert.ok(result.metrics.submittedCharacters > 0);
    assert.equal(result.metrics.usageTotals.inputTokens, 11);
    assert.equal(result.metrics.usageTotals.cacheReadTokens, 2);
    assert.equal(result.modelRequests.length, 1);
    assert.ok(requests.some(({ path }) => path.endsWith('/memories/recall')));
    assert.ok(requests.every(({ path }) => path.endsWith('/memories/recall') || path.endsWith('/pages/tree')));
    writeFileSync(join(workspace, 'observed-result.json'), JSON.stringify(result));
    const acceptance = await runCommand(process.execPath, ['-e', 'const r=JSON.parse(require("fs").readFileSync("observed-result.json"));require("assert").equal(r.metrics.usageTotals.outputTokens,5);'], { cwd: workspace, timeoutMs: 2000 });
    assert.equal(acceptance.exitCode, 0, acceptance.stderr);
    rmSync(join(tmpdir(), 'hindsight-dsh', `${result.sessionId}.json`), { force: true });
    entries.find((entry) => entry.id === 'test-model').config.extraSession = true;
    writeFileSync(cordisConfigPath, JSON.stringify(entries));
    const withExtra = await runDshTask({ runtime: { hostPackageJson: hostAnchor, cordisConfigPath }, model: { provider: 'evaluation-test', model: 'fixture' }, workspace, settings, task: { prompt: 'Ask the auxiliary agent too.' }, timeoutMs: 10000 }, checkpoint);
    assert.equal(withExtra.status, 'completed', JSON.stringify(withExtra));
    assert.equal(withExtra.modelRequests.length, 2);
    assert.equal(withExtra.metrics.recalls.length, 1, 'other session observations must not enter the main task recall counts');
    assert.equal(withExtra.metrics.usageTotals, null, 'main session accounting cannot stand in for whole task usage');
    assert.equal(withExtra.metrics.mainSessionUsageTotals.inputTokens, 11);
    assert.equal(withExtra.metrics.additionalSessionModelRequests, 1);
    for (const id of [withExtra.sessionId, `aux-${withExtra.sessionId}`]) rmSync(join(tmpdir(), 'hindsight-dsh', `${id}.json`), { force: true });
    entries.find((entry) => entry.id === 'test-model').config = { extraSession: false, failModel: true };
    writeFileSync(cordisConfigPath, JSON.stringify(entries));
    const failed = await runDshTask({ runtime: { hostPackageJson: hostAnchor, cordisConfigPath }, model: { provider: 'evaluation-test', model: 'fixture' }, workspace, settings, task: { prompt: 'Record a model failure.' }, timeoutMs: 10000 }, checkpoint);
    assert.equal(failed.phase, 'finished');
    assert.equal(failed.status, 'failed');
    const errorSnapshot = snapshots.find((snapshot) => snapshot.sessionId === failed.sessionId && snapshot.errors.some((error) => error.includes('snapshot-model-failure')));
    assert.notEqual(errorSnapshot.phase, 'finished', 'agent errors must be saved when observed');
    assert.equal(errorSnapshot.metrics.usageTotals, null);
    rmSync(join(tmpdir(), 'hindsight-dsh', `${failed.sessionId}.json`), { force: true });
  });

  await test('worker snapshots survive forced termination during real DSH lifecycle waits', { timeout: 20000 }, async (suite) => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-worker-snapshots-'));
    suite.after(() => rmSync(directory, { recursive: true, force: true }));
    const isolatedPackage = join(directory, 'official');
    mkdirSync(join(isolatedPackage, 'dist'), { recursive: true });
    for (const file of ['dist/dsh.js', 'package.json']) cpSync(join(officialPackagePath, file), join(isolatedPackage, file));
    const setupPath = join(directory, 'setup.mjs');
    writeFileSync(setupPath, `import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { memoryTransport } from ${JSON.stringify(new URL('./fixture.mjs', import.meta.url).href)};
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const key of Object.keys(process.env).filter((key) => key.startsWith('HINDSIGHT_'))) delete process.env[key];
Object.assign(process.env, { HINDSIGHT_CONFIG: input.nativePath, HINDSIGHT_LOG_FILE: input.logPath, HINDSIGHT_DIAG_FILE: input.diagPath, HINDSIGHT_USAGE_FILE: input.usagePath });
registerHooks({ resolve(name, context, next) { return name === '@deepseek-ai/dsh-session' ? { url: ${JSON.stringify(hostUrl('@deepseek-ai/dsh-session'))}, shortCircuit: true } : next(name, context); } });
await memoryTransport((request) => {
  if (request.path.endsWith('/pages/tree')) return { roots: [] };
  throw new Error('Unexpected memory request: ' + request.path);
});
`);
    const modelPath = join(directory, 'model.mjs');
    writeFileSync(modelPath, `import { writeFileSync } from 'node:fs';
import { LlmAdapter } from ${JSON.stringify(hostUrl('@deepseek-ai/dsh-llm'))};
import { appendPluginRecord } from ${JSON.stringify(hostUrl('@deepseek-ai/dsh-session'))};
export const inject = ['llm', 'agentLoop', 'hindsightManagerObservation'];
export async function apply(ctx, config) {
  const block = () => { writeFileSync(config.markerPath, config.blockAt); return new Promise(() => { setInterval(() => {}, 1000); }); };
  if (config.blockAt === 'boot') await block();
  ctx.on('agent/created', async ({ agent }) => {
    if (config.blockAt === 'create') {
      appendPluginRecord(agent.session, 'plugin:evaluation-fixture/creation', { observed: 'before create returns' });
      await block();
    }
    if (config.blockAt === 'flush') ctx.hindsightManagerObservation.flush = block;
  });
  ctx.effect(() => async () => { if (config.blockAt === 'dispose') await block(); });
  class Model extends LlmAdapter {
    async *stream() {
      if (config.blockAt === 'running') await block();
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'Completed task.' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Completed task.' } };
      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 } };
      yield { type: 'finish', reason: 'stop' };
    }
  }
  ctx.llm.registerAdapter(['snapshot-test'], new Model());
}
`);
    for (const blockAt of ['dispose', 'running', 'boot', 'flush', 'create']) await suite.test(blockAt, { timeout: 4000 }, async (t) => {
      const trial = join(directory, blockAt);
      const workspace = join(trial, 'workspace');
      mkdirSync(workspace, { recursive: true });
      const nativePath = join(trial, 'coding-agent.json');
      const resultPath = join(trial, 'runtime.json');
      const markerPath = join(trial, 'blocked.txt');
      const settings = { serverMode: 'self-hosted', apiUrl: memoryOrigin, bankId: 'snapshot-bank', autoInject: 'none', retainSessions: false,
        autoSeed: false, autoUpdate: false, codebaseSurvey: false, manageBankConfig: false, dynamicBankId: false, optInOnly: false };
      writeFileSync(nativePath, JSON.stringify(settings));
      const plugins = ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-llm', 'dsh-agent-loop'];
      const entries = plugins.map((name) => ({ id: name, name: hostUrl(`@deepseek-ai/${name}`), ...(name === 'dsh-agent-loop' ? { config: { agents: [], maxParallelToolCalls: 1 } } : {}) }));
      entries.push({ id: 'model', name: pathToFileURL(modelPath).href, config: { blockAt, markerPath } });
      entries.push({ id: 'manager', name: new URL('../../index.js', import.meta.url).href, config: { configPath: nativePath, officialPackagePath: isolatedPackage } });
      entries.push({ id: 'hindsight', name: pathToFileURL(join(isolatedPackage, 'dist/dsh.js')).href });
      const cordisConfigPath = join(trial, 'cordis.json');
      writeFileSync(cordisConfigPath, JSON.stringify(entries));
      const inputPath = join(trial, 'input.json');
      writeFileSync(inputPath, JSON.stringify({ runtime: { hostPackageJson: hostAnchor, cordisConfigPath }, model: { provider: 'snapshot-test', model: 'fixture' },
        task: { prompt: 'Complete the task.' }, workspace, settings, timeoutMs: 300, resultPath, nativePath,
        logPath: join(trial, 'official.log'), diagPath: join(trial, 'diagnostics.jsonl'), usagePath: join(trial, 'usage.jsonl') }));
      const execution = await runCommand(process.execPath, ['--import', setupPath, new URL('../../scripts/evaluate-hindsight-worker.mjs', import.meta.url).pathname, inputPath], { cwd: workspace, timeoutMs: 2500 });
      assert.equal(execution.timedOut, true, JSON.stringify(execution));
      assert.equal(execution.signal, 'SIGKILL');
      assert.equal(readFileSync(markerPath, 'utf8'), blockAt, execution.stderr);
      assert.ok(existsSync(resultPath), 'acquired evidence must exist before blocked lifecycle work returns');
      const runtime = JSON.parse(readFileSync(resultPath, 'utf8'));
      if (runtime.sessionId) t.after(() => rmSync(join(tmpdir(), 'hindsight-dsh', `${runtime.sessionId}.json`), { force: true }));
      assert.notEqual(runtime.phase, 'finished');
      assert.notEqual(runtime.status, 'completed');
      assert.ok(Array.isArray(runtime.modelRequests));
      assert.ok(Array.isArray(runtime.errors));
      if (blockAt === 'boot') {
        assert.equal(runtime.phase, 'booting');
        assert.equal(runtime.metrics, null);
      } else {
        assert.ok(runtime.events.length > 0);
        assert.equal(runtime.metrics.usageTotals, null, 'an unfinished task cannot claim full task usage');
        if (blockAt === 'create') assert.ok(runtime.events.some((event) => event.type === 'plugin:evaluation-fixture/creation'));
        else assert.equal(runtime.modelRequests.length, 1);
        if (blockAt === 'running') assert.equal(runtime.status, 'timed_out', 'the cancellation deadline must be persisted even when the model ignores it');
        if (['dispose', 'flush'].includes(blockAt)) {
          assert.equal(runtime.events.filter((event) => event.type === 'assistant/message').length, 1);
          assert.equal(runtime.metrics.usageByStep[0].usage.inputTokens, 11);
          assert.equal(runtime.metrics.mainSessionUsageTotals.outputTokens, 5);
        }
        if (blockAt === 'dispose') assert.equal(runtime.phase, 'finalizing');
      }
    });
  });
}
