import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture, send, eventsOf } from './fixture.mjs';

export async function registerTests(officialPackagePath) {
  await test('unmodified official 0.8.8 accepts native settings and keeps upstream cadence', async (suite) => {
    for (const mode of ['recall', 'pages', 'reflect', 'none']) {
      await suite.test(`official ${mode} mode through real DSH`, async (t) => {
        const f = await fixture(t, officialPackagePath, { settings: { autoInject: mode, recallOptions: { budget: 'high', max_tokens: 777, types: ['world'] } } });
        const agent = await f.createAgent();
        send(agent, 'release policy'); await agent.whenIdle(); await f.settle();
        assert.equal(f.modelCalls.length, 1);
        const suffix = { recall: '/memories/recall', pages: '/pages/search', reflect: '/reflect' }[mode];
        if (suffix) assert.equal(f.requests.filter(({ path }) => path.endsWith(suffix)).length, 1);
        else assert.equal(f.requests.filter(({ path }) => /\/memories\/recall$|\/pages\/search$|\/reflect$/.test(path)).length, 0);
        if (mode === 'pages') {
          const record = eventsOf(agent, 'plugin:dsh-hindsight-manager/recall').at(-1);
          assert.equal(record.stages[0].references.items[0].id, 'page-1');
          const detail = await f.request('detail', { sessionId: agent.session.header.id,
            query: { kind: 'page', recordId: record.recallId, referenceId: 'page-1', stage: '0' } });
          assert.equal(detail.data.markdown, 'Saved page');
        }
        if (mode === 'recall') {
          const request = f.requests.find(({ path }) => path.endsWith(suffix));
          assert.equal(request.body.budget, 'high'); assert.equal(request.body.max_tokens, 777); assert.deepEqual(request.body.types, ['world']);
          send(agent, 'second prompt'); await agent.whenIdle(); await f.settle();
          assert.equal(f.requests.filter(({ path }) => path.endsWith(suffix)).length, 1, 'manager passive mode preserves upstream first-result cadence');
        }
        const injected = eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:hindsight');
        assert.ok(injected.length > 0);
        assert.ok(injected.every(({ source }) => !Object.hasOwn(source, 'hindsight')), 'upstream source is not extended');
      });
    }
    await suite.test('manager cadence retrieves on configured turns while only official plugin retains', async (t) => {
      const f = await fixture(t, officialPackagePath, { settings: { autoInject: 'none', retainSessions: true },
        managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 2, timeoutMs: 1000,
          recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
      const agent = await f.createAgent();
      for (const prompt of ['first topic', 'second topic', 'third topic']) { send(agent, prompt); await agent.whenIdle(); await f.settle(); }
      const recalls = f.requests.filter(({ path }) => path.endsWith('/memories/recall'));
      assert.deepEqual(recalls.map(({ body }) => body.query), ['first topic', 'third topic']);
      assert.ok(recalls.every(({ body }) => body.max_tokens === 123));
      const injected = eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:dsh-hindsight-manager');
      assert.equal(injected.length, 2);
      for (let count = 0; count < 20; count++) { await new Promise((resolve) => setTimeout(resolve, 10)); await f.settle(); if (f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/memories')).length === 3) break; }
      const writes = f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/memories'));
      assert.equal(writes.length, 3, 'one official writeback per user turn');
      assert.ok(writes.every(({ body }) => !JSON.stringify(body).includes('Memory about')), 'manager-injected memory is excluded from official transcript');
      assert.ok(eventsOf(agent, 'plugin:dsh-hindsight-manager/recall').every(({ source }) => source === 'manager'));
    });
    for (const withManager of [false, true]) await suite.test(`dynamic bank disables top-level official body, manager=${withManager}`, async (t) => {
      const f = await fixture(t, officialPackagePath, { withManager,
        settings: { dynamicBankId: true, bankIdTemplate: 'review::{project}', autoInject: 'reflect',
          banks: { 'review::workspace': { bank: 'shared-bank', autoInject: 'none' } } },
        managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 1000,
          recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
      const agent = await f.createAgent();
      send(agent, 'release policy'); await agent.whenIdle(); await f.settle();
      assert.equal(f.modelCalls.length, 1);
      assert.equal(f.requests.filter(({ path }) => path.endsWith('/reflect')).length, 0);
      assert.equal(f.requests.filter(({ path }) => path.endsWith('/memories/recall')).length, withManager ? 1 : 0);
      assert.ok(f.requests.some(({ path }) => path.includes('/banks/shared-bank/') && path.endsWith('/pages/tree')));
      assert.equal(f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/memories')).length, 0);
    });
    for (const source of ['optInPaths', 'mapPathToBank']) for (const withManager of [false, true]) {
      await suite.test(`external worktree inherits main-repository ${source}, manager=${withManager}`, async (t) => {
        const f = await fixture(t, officialPackagePath, { withManager,
          settings: { autoInject: 'none', optInOnly: true },
          managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 1000,
            recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
        const main = join(dirname(f.root), 'main');
        mkdirSync(main);
        const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
        git('-c', 'init.defaultBranch=main', 'init', main);
        git('-C', main, '-c', 'user.name=Runtime Fixture', '-c', 'user.email=runtime@example.invalid',
          'commit', '--allow-empty', '-m', 'fixture');
        rmdirSync(f.root);
        git('-C', main, 'worktree', 'add', '--detach', f.root);
        const cwd = join(f.root, 'nested');
        mkdirSync(cwd);
        const routing = source === 'optInPaths' ? { optInPaths: [main] } : { mapPathToBank: { [main]: 'observations' } };
        writeFileSync(f.configPath, JSON.stringify({ ...f.native, ...routing }));
        const agent = await f.createAgent({ cwd });
        send(agent, 'release policy'); await agent.whenIdle(); await f.settle();
        assert.equal(f.modelCalls.length, 1);
        assert.ok(f.requests.some(({ path }) => path.endsWith('/pages/tree')), 'official recognizes main-repository ownership');
        assert.equal(f.requests.filter(({ path }) => path.endsWith('/memories/recall')).length, withManager ? 1 : 0);
        assert.equal(f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/memories')).length, 0);
      });
    }
    await suite.test('cached upstream recall prevents a second automatic owner after the file changes', async (t) => {
      const message = 'Official automatic retrieval already ran in this step; restart DSH with autoInject=none before enabling manager recall';
      const f = await fixture(t, officialPackagePath, { settings: { autoInject: 'recall' }, expectedErrors: [message],
        managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 1000,
          recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
      const agent = await f.createAgent();
      // session-start has initialized the upstream workspace; the on-disk value changes only afterwards.
      await f.ctx.parallel('agent/session-start', { agent });
      writeFileSync(f.configPath, JSON.stringify({ ...f.native, autoInject: 'none' }));
      send(agent, 'cached official settings'); await agent.whenIdle(); await f.settle();
      assert.deepEqual(f.errors, [message]);
      assert.equal(f.requests.filter(({ path }) => path.endsWith('/memories/recall')).length, 1);
      assert.equal(f.modelCalls.length, 0);
      assert.equal(eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:dsh-hindsight-manager').length, 0);
    });
    await suite.test('cancelled manager retrieval submits no body and sends no extra recall', { timeout: 3000 }, async (t) => {
      const f = await fixture(t, officialPackagePath, { settings: { autoInject: 'none' },
        managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 2000,
          recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
      const agent = await f.createAgent();
      let release; let arrived;
      const started = new Promise((resolve) => { arrived = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      f.responses.recall = async () => { arrived(); await gate; return { results: [{ id: 'late-fact', text: 'Late memory' }] }; };
      t.after(() => release());
      send(agent, 'cancel this request'); await started;
      agent.cancel({ kind: 'user' }); await agent.whenIdle(); release(); await f.settle();
      assert.equal(f.requests.filter(({ path }) => path.endsWith('/memories/recall')).length, 1);
      assert.equal(f.modelCalls.length, 0);
      assert.equal(eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:dsh-hindsight-manager').length, 0);
      assert.equal(eventsOf(agent, 'plugin:dsh-hindsight-manager/recall').at(-1).status, 'cancelled');
    });
    for (const settings of [{ disabled: true }, { optInOnly: true }]) await suite.test(`manager permits a normal reply when upstream opts out: ${JSON.stringify(settings)}`, async (t) => {
      const f = await fixture(t, officialPackagePath, { settings: { ...settings, autoInject: 'none' },
        managerSettings: { autoRecall: { enabled: true, mode: 'recall', everyTurns: 1, timeoutMs: 1000,
          recallOptions: { budget: 'low', max_tokens: 123, types: ['world'] } } } });
      const agent = await f.createAgent(); send(agent, 'ordinary task'); await agent.whenIdle(); await f.settle();
      assert.equal(f.requests.filter(({ path }) => path.endsWith('/memories/recall')).length, 0);
      assert.equal(f.modelCalls.length, 1);
      assert.equal(eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:dsh-hindsight-manager').length, 0);
    });
  });
}
