import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, send } from './fixture.mjs';
import { measureSession, verifyObservations } from '../../scripts/evaluate-hindsight-worker.mjs';

export async function registerEvaluationTests(officialPackagePath) {
  await test('evaluation measures actual original-plugin messages and manager request evidence', async (t) => {
    const f = await fixture(t, officialPackagePath, { settings: { recallOptions: { budget: 'low', max_tokens: 2000, types: ['world'] } } });
    const agent = await f.createAgent(); send(agent, 'evaluation query'); await agent.whenIdle(); await f.settle();
    const events = agent.session.snapshotEvents();
    const metrics = measureSession(events);
    assert.ok(metrics.submittedCharacters > 0); assert.equal(metrics.recalls.length, 1);
    const evidence = verifyObservations(metrics.recalls, f.native);
    assert.equal(evidence.status, 'observed');
    assert.equal(metrics.submissions[0].sourceKind, 'plugin:hindsight');
  });
}
