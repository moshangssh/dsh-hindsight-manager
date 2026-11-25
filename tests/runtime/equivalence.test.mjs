import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, send, eventsOf } from './fixture.mjs';

export async function registerEquivalenceTests(officialPackagePath) {
  await test('passive manager preserves original official HTTP and injected content', async (suite) => {
    const outcomes = [];
    for (const withManager of [false, true]) await suite.test(withManager ? 'with manager' : 'official alone', async (t) => {
      const f = await fixture(t, officialPackagePath, { withManager, settings: { autoInject: 'recall', retainSessions: true } });
      const agent = await f.createAgent(); send(agent, 'identical query'); await agent.whenIdle(); await f.settle();
      for (let count = 0; count < 20; count++) {
        await new Promise((resolve) => setTimeout(resolve, 10)); await f.settle();
        if (f.requests.some(({ method, path }) => method === 'POST' && path.endsWith('/memories'))) break;
      }
      const retain = f.requests.find(({ method, path }) => method === 'POST' && path.endsWith('/memories'));
      assert.ok(retain, 'official final transcript is sent');
      assert.ok(retain.body.items.length > 0);
      outcomes.push({
        requests: f.requests.filter(({ method, path }) => !(method === 'POST' && path.endsWith('/memories'))).map(({ method, path, body }) => ({ method, path, body })),
        retainedContent: retain.body.items.map(({ content }) => content.replaceAll(agent.session.header.id, '<session>').replaceAll(f.root, '<workspace>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<timestamp>')),
        injected: eventsOf(agent, 'user/message').filter(({ source }) => source?.kind === 'plugin:hindsight').map(({ content, source }) => ({ content, source })),
      });
    });
    assert.deepEqual(outcomes[1], outcomes[0]);
  });
}
