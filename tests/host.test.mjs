import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { hostModule, hostUrl } from './host-modules.mjs';
const { Session, SessionStore, appendPluginRecord, deriveEventMessage } = await hostModule('@deepseek-ai/dsh-session');
import { ACTIVITY_EVENT, SUBMISSION_EVENT, createActivityTracker, registerActivity } from '../activity.js';

function resolveSession(t) {
  const sessionUrl = hostUrl('@deepseek-ai/dsh-session');
  const resolver = registerHooks({ resolve(name, context, next) {
    assert.equal(name.includes('hindsight-coding-agents'), false, 'observer must not import an official runtime');
    return name === '@deepseek-ai/dsh-session' ? { url: sessionUrl, shortCircuit: true } : next(name, context);
  } });
  t.after(() => resolver.deregister());
}

test('DSH stores and restores activity without adding it to model context', async (t) => {
  const session = Session.create('hindsight-activity-host-test');
  session.append('turn/start', { turn: 1 });
  const activity = createActivityTracker(appendPluginRecord);
  t.after(() => activity.dispose());
  await activity.tool(session, 'hindsight_read_page', async () => 'private memory');
  const records = session.snapshotEvents().filter((event) => event.type === ACTIVITY_EVENT);
  assert.equal(records.length, 3);
  assert.equal(records[2].data.operation.status, 'completed');
  for (const record of records) {
    assert.equal(record.ignorable, true);
    assert.equal(record.data.turn, null);
    assert.equal(record.data.ownerTurn, 1);
    assert.equal(deriveEventMessage(record), null);
  }
  const restored = Session.create('hindsight-activity-restored', JSON.parse(JSON.stringify(session.snapshotEvents())));
  assert.deepEqual(restored.snapshotEvents().filter((event) => event.type === ACTIVITY_EVENT), records);
});

test('optional host observer publishes its own service and disposes with its plugin', async (t) => {
  resolveSession(t);
  const { Context } = await hostModule('@deepseek-ai/cordis');
  const ctx = new Context();
  ctx.provide('agents', {});
  ctx.provide('tools', {});
  let activity;
  const plugin = await ctx.plugin({ name: 'activity-test', async apply(owner) {
    await registerActivity(owner, { onReady(value) { activity = value; } });
  } });
  t.after(() => plugin.dispose());
  assert.equal(ctx.hindsightManagerObservation, activity);
  const session = Session.create('activity-observer-test');
  session.append('turn/start', { turn: 1 });
  const agent = { session };
  await ctx.waterfall('agent/pre-step', { agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
  const result = { isError: true, error: { code: 'TOOL_FAILED' }, content: [] };
  assert.equal(await ctx.waterfall('tools/execute', { name: 'hindsight_read_page', agent }, async () => result), result);
  assert.equal(session.snapshotEvents().at(-1).data.operation.status, 'failed');
  const count = session.snapshotEvents().length;
  await plugin.dispose();
  assert.equal(activity, null);
  assert.equal(ctx.hindsightManagerObservation, undefined);
  await ctx.waterfall('tools/execute', { name: 'hindsight_read_page', agent }, async () => result);
  assert.equal(session.snapshotEvents().length, count);
});

test('real session append observes official committed messages after the mutation lock and survives replay', async (t) => {
  resolveSession(t);
  const { Context } = await hostModule('@deepseek-ai/cordis');
  const ctx = new Context();
  ctx.provide('agents', {});
  ctx.provide('tools', {});
  const plugin = await ctx.plugin({ name: 'submission-test', async apply(owner) { await registerActivity(owner); } });
  t.after(() => plugin.dispose());
  await ctx.plugin(SessionStore);
  const session = ctx.sessions.create('submission-host');
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  const activity = ctx.hindsightManagerObservation;
  const source = { kind: 'plugin:hindsight', form: 'recall' };
  session.append('user/message', { id: 'official-id', role: 'user', source, turn: 1, step: 2,
    content: [{ type: 'text', text: '<hindsight_memory>actual committed body</hindsight_memory>' }] }, { surfaceOp: 'append' });
  const before = session.deriveMessages();
  assert.equal(session.snapshotEvents().filter((event) => event.type === SUBMISSION_EVENT).length, 0);
  await activity.flush();
  const [record] = session.snapshotEvents().filter((event) => event.type === SUBMISSION_EVENT);
  assert.deepEqual([record.data.ownerTurn, record.data.step, record.data.messageId], [1, 2, 'official-id']);
  assert.equal(record.data.bodyPresent, true);
  assert.equal(record.data.recallId, 'message:official-id', 'an unobserved request cannot be reconstructed from a committed message');
  assert.equal(record.data.protocolVersion, 2);
  assert.equal(record.ignorable, true);
  assert.equal(deriveEventMessage(record), null);
  assert.deepEqual(session.deriveMessages(), before);
  assert.deepEqual(source, { kind: 'plugin:hindsight', form: 'recall' });
  const restored = Session.create('submission-restored', JSON.parse(JSON.stringify(session.snapshotEvents())));
  assert.deepEqual(restored.deriveMessages(), before);
  assert.deepEqual(restored.snapshotEvents().filter((event) => event.type === SUBMISSION_EVENT), [record]);
});
