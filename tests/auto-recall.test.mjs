import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerAutoRecall } from '../auto-recall.js';
import { resolveWorkspaceOverrides } from '../index.js';

test('same-turn steering does not consume the next user-turn recall interval', async (t) => {
  let preStep;
  const cleanup = [];
  const ctx = {
    on(name, callback) { if (name === 'agent/pre-step') preStep = callback; return () => {}; },
    effect(callback) { cleanup.push(callback()); },
  };
  const target = { apiUrl: 'http://memory.fixture', bankId: 'project' };
  const tracker = { flush: async () => {}, hasBodyRequest: () => false, getTarget: () => target,
    withScope: (_agent, _turn, _step, fn) => fn() };
  const queries = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    queries.push(JSON.parse(options.body).query);
    return Response.json({ results: [{ text: 'A remembered fact' }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; for (const dispose of cleanup) dispose(); });
  registerAutoRecall(ctx, { config: { enabled: true, mode: 'recall', everyTurns: 2, timeoutMs: 1000,
    recallOptions: { budget: 'low', max_tokens: 100, types: ['world'] } },
  getOfficialSettings: () => ({ autoInject: 'none', disabled: false, optInOnly: false }),
  resolveWorkspaceOverrides, resolveConnection: () => target, getTracker: () => tracker });
  const agent = { session: { header: { id: 'session', cwd: '/fixture' } } };
  const invoke = async (turn, step, text) => preStep({ agent, turn, step, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: text === null ? [] : [{ id: `${turn}:${step}`, role: 'user',
      source: { kind: 'user' }, content: [{ type: 'text', text }] }] }));
  await invoke(1, 1, 'first');
  await invoke(1, 2, 'steering');
  await invoke(1, 3, null);
  await invoke(2, 1, 'second turn');
  await invoke(3, 1, 'third turn');
  assert.deepEqual(queries, ['first', 'steering', 'third turn']);
});

function configuredRecall(t, official, { observed = true, cwd = '/repo' } = {}) {
  let preStep;
  const cleanup = [];
  const ctx = {
    on(name, callback) { if (name === 'agent/pre-step') preStep = callback; return () => {}; },
    effect(callback) { cleanup.push(callback()); },
  };
  const target = { apiUrl: 'http://memory.fixture', bankId: 'target', workspaceRoot: '/repo' };
  const tracker = { flush: async () => {}, hasBodyRequest: () => false, getTarget: () => observed ? target : null,
    withScope: (_agent, _turn, _step, fn) => fn() };
  const queries = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    queries.push(JSON.parse(options.body).query);
    return Response.json({ results: [{ text: 'A remembered fact' }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; for (const dispose of cleanup) dispose(); });
  registerAutoRecall(ctx, { config: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 1000,
    recallOptions: { budget: 'low', max_tokens: 100, types: ['world'] } },
  getOfficialSettings: () => ({ autoInject: 'none', mapPathToBank: { '/repo': 'target' }, ...official }),
  resolveWorkspaceOverrides, resolveConnection: () => target, getTracker: () => tracker });
  const decision = { kind: 'enter', messages: [{ id: 'user-1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'current goal' }] }] };
  return { queries, decision, invoke: () => preStep({ agent: { session: { header: { cwd } } },
    turn: 1, step: 1, signal: new AbortController().signal }, async () => decision) };
}

test('an unrelated workspace retrieval mode does not block the current manager recall', async (t) => {
  const f = configuredRecall(t, { paths: { '/unrelated': { autoInject: 'reflect' } } });
  const result = await f.invoke();
  assert.deepEqual(f.queries, ['current goal']);
  assert.equal(result.messages.length, 2);
});

test('an unrelated disabled alias does not disable the current original bank', async (t) => {
  const f = configuredRecall(t, { banks: { other: { bank: 'target', disabled: true } } });
  const result = await f.invoke();
  assert.deepEqual(f.queries, ['current goal']);
  assert.equal(result.messages.length, 2);
});

test('a dynamic original bank can disable top-level official retrieval', async (t) => {
  const f = configuredRecall(t, { mapPathToBank: undefined, dynamicBankId: true,
    bankIdTemplate: 'review::{project}', autoInject: 'reflect',
    banks: { 'review::repo': { bank: 'target', autoInject: 'none' } } });
  assert.equal((await f.invoke()).messages.length, 2);
  assert.deepEqual(f.queries, ['current goal']);
});

test('unavailable dynamic context is explicit only when the observed workspace is in scope', async (suite) => {
  const official = { mapPathToBank: undefined, bankIdTemplate: '{user}' };
  await suite.test('an observed in-scope workspace reports the missing context', async (t) => {
    const f = configuredRecall(t, official);
    await assert.rejects(f.invoke(), /bank template requires explicit user/);
    assert.deepEqual(f.queries, []);
  });
  await suite.test('an unobserved ordinary chat remains usable', async (t) => {
    const f = configuredRecall(t, official, { observed: false });
    assert.equal(await f.invoke(), f.decision);
  });
  await suite.test('an explicitly excluded workspace does not require template context', async (t) => {
    const f = configuredRecall(t, { ...official, optInOnly: true });
    assert.equal(await f.invoke(), f.decision);
  });
  await suite.test('an observed workspace with no cwd remains unknown', async (t) => {
    const f = configuredRecall(t, {}, { cwd: null });
    await assert.rejects(f.invoke(), /workspace directory is unavailable/);
    assert.deepEqual(f.queries, []);
  });
});

test('only the selected path and original bank determine retrieval conflicts', async (suite) => {
  for (const official of [
    { paths: { '/repo': { autoInject: 'reflect' } } },
    { banks: { target: { autoInject: 'pages' } } },
    { banks: { target: { autoReflect: true } } },
  ]) await suite.test(JSON.stringify(official), async (t) => {
    const f = configuredRecall(t, official);
    await assert.rejects(f.invoke(), /requires official autoInject=none/);
    assert.deepEqual(f.queries, []);
  });
});

test('bank overrides follow path overrides while the global disable remains final', async (suite) => {
  await suite.test('bank can disable a path retrieval mode and re-enable its memory', async (t) => {
    const f = configuredRecall(t, { paths: { '/repo': { autoInject: 'reflect', disabled: true } },
      banks: { target: { autoInject: 'none', disabled: false } } });
    assert.equal((await f.invoke()).messages.length, 2);
    assert.deepEqual(f.queries, ['current goal']);
  });
  await suite.test('a selected bank disable still skips automatic recall', async (t) => {
    const f = configuredRecall(t, { banks: { target: { disabled: true } } });
    assert.equal(await f.invoke(), f.decision);
    assert.deepEqual(f.queries, []);
  });
  await suite.test('a global disable cannot be undone by a path or bank', async (t) => {
    const f = configuredRecall(t, { disabled: true, paths: { '/repo': { disabled: false } }, banks: { target: { disabled: false } } });
    assert.equal(await f.invoke(), f.decision);
    assert.deepEqual(f.queries, []);
  });
});
