import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, send, eventsOf } from './fixture.mjs';
import { RECALL_EVENT, WRITEBACK_EVENT } from '../../activity.js';

export async function registerObservationTests(officialPackagePath) {
  await test('manager observes original official requests and actual DSH submissions', async (suite) => {
    await suite.test('same-response fact references stay outside model messages', async (t) => {
      const f = await fixture(t, officialPackagePath);
      const agent = await f.createAgent();
      send(agent, 'release policy'); await agent.whenIdle(); await f.settle();
      const records = eventsOf(agent, RECALL_EVENT);
      const final = records.at(-1);
      assert.equal(final.protocolVersion, 2); assert.equal(final.ownerTurn, 1); assert.equal(final.status, 'completed');
      assert.equal(final.target.bankId, 'observations');
      assert.deepEqual(final.stages[0].references.items.map(({ id }) => id), ['fact-1']);
      assert.equal(final.stages[0].references.items[0].documentId, 'doc-1');
      assert.equal(f.requests.find(({ path }) => path.endsWith('/memories/recall')).body.query, 'release policy');
      const submissions = eventsOf(agent, 'plugin:dsh-hindsight-manager/submission');
      assert.equal(submissions.length, 1); assert.equal(submissions[0].recallId, `message:${submissions[0].messageId}`); assert.ok(submissions[0].candidateRecallIds.includes(final.recallId));
      const model = JSON.stringify(f.modelCalls);
      assert.match(model, /Memory about release policy/);
      assert.doesNotMatch(model, /candidateRecallIds|serverOperationIds|protocolVersion|fact-1|doc-1/);
      const state = await f.request('runtime', { sessionId: agent.session.header.id });
      assert.equal(state.status, 'observed');
      const before = f.requests.length;
      const recallCount = eventsOf(agent, RECALL_EVENT).length;
      for (const kind of ['memory', 'document']) {
        const detail = await f.request('detail', { sessionId: agent.session.header.id,
          query: { kind, recordId: final.recallId, referenceId: 'fact-1', stage: '0' } });
        assert.equal(detail.status, 'ok');
      }
      await f.settle();
      assert.ok(f.requests.slice(before).every(({ method }) => method === 'GET'));
      assert.equal(eventsOf(agent, RECALL_EVENT).length, recallCount, 'detail requests are not new recalls');
    });
    await suite.test('concurrent sessions keep recall results and writeback batches with their owners', async (t) => {
      const f = await fixture(t, officialPackagePath, { settings: { retainSessions: true } });
      const first = await f.createAgent(); const second = await f.createAgent();
      f.responses.recall = ({ body }) => ({ results: [{ id: body.query, text: `Memory for ${body.query}` }] });
      let release; let arrived;
      const pending = new Promise((resolve) => { arrived = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      let retainCount = 0;
      f.responses.retain = async () => {
        const index = ++retainCount;
        if (index === 1) { arrived(); await gate; }
        return { success: true, async: true, operation_ids: [`operation-${index}-a`, `operation-${index}-b`] };
      };
      send(first, 'first-session'); send(second, 'second-session');
      await Promise.all([first.whenIdle(), second.whenIdle()]); await pending;
      send(first, 'next-turn'); await first.whenIdle();
      release();
      for (let count = 0; count < 20; count++) { await new Promise((resolve) => setTimeout(resolve, 10)); await f.settle(); if (eventsOf(first, WRITEBACK_EVENT).filter(({ status }) => status === 'submitted').length >= 2) break; }
      for (const [agent, expected] of [[first, 'first-session'], [second, 'second-session']]) {
        assert.equal(eventsOf(agent, RECALL_EVENT).at(-1).stages[0].references.items[0].id, expected);
        const writes = eventsOf(agent, WRITEBACK_EVENT).filter(({ status }) => status === 'submitted');
        assert.ok(writes.length > 0); assert.ok(writes.every(({ serverOperationIds }) => serverOperationIds.length === 2));
      }
      const batch = eventsOf(first, WRITEBACK_EVENT).find(({ status }) => status === 'submitted');
      const beforeDetail = f.requests.length;
      const detail = await f.request('detail', { sessionId: first.session.header.id,
        query: { kind: 'operation', recordId: batch.writebackId, batchId: batch.batchId, referenceId: batch.serverOperationIds[0] } });
      assert.equal(detail.data.status, 'completed');
      assert.ok(f.requests.slice(beforeDetail).every(({ method }) => method === 'GET'));
      assert.deepEqual(eventsOf(first, WRITEBACK_EVENT).filter(({ status }) => status === 'submitted').map(({ ownerTurn }) => ownerTurn).sort(), [1, 2]);
    });
  });
}
