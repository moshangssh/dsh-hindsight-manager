import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Duplex } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { ACTIVITY_EVENT, RECALL_EVENT, WRITEBACK_EVENT, SUBMISSION_EVENT, createActivityTracker } from '../activity.js';
import activityConfig from '../activity.config.json' with { type: 'json' };
import { hostModule } from './host-modules.mjs';
const { Context } = await hostModule('@deepseek-ai/cordis');
const { Agent, fetch: undiciFetch } = await hostModule('undici');

function session(id = 'owner') {
  const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }, { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } }];
  return { header: { id }, events, snapshotEvents: () => events };
}
function tracker(t) {
  const activity = createActivityTracker((owner, type, data) => owner.events.push({ type, data: structuredClone(data), seq: owner.events.length }));
  t.after(() => activity.dispose());
  return activity;
}
function lifecycle(activity) {
  const ctx = new Context();
  ctx.on('internal/dispatch', activity.observeDispatch);
  return ctx;
}
function records(owner, type) { return owner.events.filter((event) => event.type === type).map((event) => event.data); }
function latest(owner, type, key) { return [...new Map(records(owner, type).map((data) => [data[key], data])).values()]; }
function operations(owner) { return records(owner, ACTIVITY_EVENT).filter((data) => data.operation).reduce((map, data) => map.set(data.operation.id, data), new Map()); }
const run = (ctx, owner, turn = 1, step = 1) => ctx.waterfall('agent/pre-step', { agent: { session: owner }, turn, step }, () => {});

// Real HTTP bytes through Undici's parser and diagnostics. No diagnostics events
// are fabricated and no global fetch/dispatcher is replaced.
async function server(t, handler) {
  const dispatcher = new Agent({ connect(_options, connected) {
    let incoming = Buffer.alloc(0);
    let delivered = false;
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) {
      incoming = Buffer.concat([incoming, chunk]);
      const end = incoming.indexOf('\r\n\r\n');
      if (end !== -1) {
        const headers = incoming.subarray(0, end).toString();
        const length = Number(/content-length: (\d+)/i.exec(headers)?.[1] ?? 0);
        if (!delivered && incoming.length >= end + 4 + length) {
          delivered = true;
          const [method, url] = headers.split(' ');
          handler({ method, url, headers, body: incoming.subarray(end + 4).toString() }, {
            end(body, { status = 200, headers: custom = {}, split } = {}) {
              const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
              socket.push(`HTTP/1.1 ${status} Response\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n${Object.entries(custom).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n`);
              if (split) { socket.push(bytes.subarray(0, split)); setImmediate(() => socket.push(bytes.subarray(split))); }
              else socket.push(bytes);
            },
            partial(body) {
              socket.push(`HTTP/1.1 200 OK\r\nContent-Length: 2000\r\nConnection: close\r\n\r\n${body}`);
            },
          });
        }
      }
      done();
    } });
    socket.setNoDelay = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
    queueMicrotask(() => connected(null, socket));
  } });
  t.after(() => dispatcher.destroy());
  return (path, options) => undiciFetch(`http://hindsight.test${path}`, { ...options, dispatcher });
}
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' }, body: JSON.stringify(body) });

test('real concurrent requests preserve session/turn, server receipt IDs and actual request parameters', async (t) => {
  const activity = tracker(t);
  const a = session('a');
  const b = session('b');
  const arrived = Promise.withResolvers();
  const calls = [];
  const fetch = await server(t, (req, res) => {
    calls.push(req);
    if (req.url.endsWith('/memories')) arrived.resolve(res);
    else res.end(JSON.stringify({ results: [{ id: 'fact-b', text: 'private retrieved text', document_id: 'doc-b', chunk_id: 'chunk-b' }, { id: 'empty', text: '  ' }, { text: 'missing id' }] }));
  });
  const ctx = lifecycle(activity);
  let pending;
  ctx.on('agent/turn-stopping', () => {
    pending = fetch('/prefix/v1/default/banks/a/memories', post({ operation_id: 'request-id-is-not-a-receipt', items: [{ content: 'private retained text' }] })).then((res) => res.json());
  });
  await ctx.serial('agent/turn-stopping', { agent: { session: a }, turn: 1, step: 1 });
  const response = await arrived.promise;
  a.events.push({ type: 'turn/start', seq: a.events.length, data: { turn: 2 } });
  ctx.on('agent/pre-step', async () => (await fetch('/prefix/v1/default/banks/b/memories/recall', post({ query: 'private question', budget: 'high', max_tokens: 3500, types: ['world'] }))).json());
  await run(ctx, b);
  response.end('{"operation_id":"server-a","operation_ids":["server-a","server-b"]}');
  assert.deepEqual(await pending, { operation_id: 'server-a', operation_ids: ['server-a', 'server-b'] });
  await activity.flush();
  const [write] = latest(a, WRITEBACK_EVENT, 'batchId');
  assert.deepEqual([write.ownerTurn, write.status, write.serverOperationIds], [1, 'submitted', ['server-a', 'server-b']]);
  assert.deepEqual(write.target, { apiUrl: 'http://hindsight.test/prefix', bankId: 'a' });
  const [recall] = latest(b, RECALL_EVENT, 'recallId');
  assert.equal(recall.protocolVersion, 2);
  assert.equal(recall.stages[0].result.count, 2);
  assert.deepEqual(recall.stages[0].references, { status: 'recorded', items: [{ kind: 'memory', id: 'fact-b', documentId: 'doc-b', chunkId: 'chunk-b' }], missingIds: 1 });
  assert.deepEqual(activity.inspect(b).request.parameters, { budget: 'high', max_tokens: 3500, types: ['world'] });
  assert.equal(recall.bodyPresent, null);
  assert.equal(records(b, WRITEBACK_EVENT).length, 0);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify([...a.events, ...b.events]), /private |secret-token|request-id-is-not-a-receipt/);
});

test('tools retain one activity while their actual HTTP requests yield references and receipts', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (req, res) => res.end(req.method === 'POST' ? '{"operation_id":"tool-write"}' : '{"id":"p1","body":"private page"}'));
  const result = await activity.tool(owner, 'hindsight_read_page', async () => {
    assert.equal([...operations(owner).values()][0].operation.status, 'running');
    return (await fetch('/v1/default/banks/b/pages/p1')).json();
  });
  assert.equal(result.body, 'private page');
  await activity.tool(owner, 'hindsight_ingest_document', async () => (await fetch('/v1/default/banks/b/memories', post({}))).json());
  await activity.flush();
  assert.deepEqual([...operations(owner).values()].map((data) => data.operation.status), ['completed', 'submitted']);
  assert.deepEqual(latest(owner, RECALL_EVENT, 'recallId')[0].stages[0].references.items, [{ kind: 'page', id: 'p1' }]);
  assert.equal(latest(owner, WRITEBACK_EVENT, 'batchId')[0].serverOperationIds[0], 'tool-write');
  const error = new Error('tool failed');
  await assert.rejects(activity.tool(owner, 'hindsight_reflect', () => { throw error; }), (value) => value === error);
  assert.equal([...operations(owner).values()].at(-1).operation.status, 'failed');
});

test('HTTP attempts stay independent; page directories are not retrieved references and reflect does not invent evidence', async (t) => {
  const activity = tracker(t);
  const owner = session();
  let reflectAttempt = 0;
  const fetch = await server(t, (req, res) => {
    if (req.url.endsWith('/reflect')) res.end(++reflectAttempt === 1 ? '{}' : '{"text":"answer"}', { status: reflectAttempt === 1 ? 503 : 200 });
    else if (req.url.endsWith('/pages/search')) res.end('{"results":[{"id":"p2","name":"name","snippet":"body"}]}');
    else res.end('{"items":[{"id":"directory-only"}]}');
  });
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => {
    for (const path of ['/reflect', '/reflect', '/pages/search']) await (await fetch(`/v1/default/banks/b${path}`, post({ query: 'goal' }))).text();
    await (await fetch('/v1/default/banks/b/pages/tree')).text();
  });
  await run(ctx, owner);
  await activity.flush();
  const recalls = latest(owner, RECALL_EVENT, 'recallId');
  assert.deepEqual(recalls.map((record) => [record.requestedMode, record.status]), [['reflect', 'failed'], ['reflect', 'completed'], ['pages', 'completed']]);
  assert.equal(recalls[1].stages[0].references.status, 'unavailable');
  assert.equal(recalls[2].stages[0].references.items[0].id, 'p2');
  assert.deepEqual([...operations(owner).values()].map((record) => record.operation.action), ['autoPages']);
  assert.doesNotMatch(JSON.stringify(recalls), /directory-only|fallback|cached_decision/);
});

test('gzip and split UTF-8 byte streams are observed without consuming or modifying the caller response', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const payload = JSON.stringify({ results: [{ id: '记忆😀', text: '正文' }] });
  const fetch = await server(t, (req, res) => req.url.includes('/gzip/')
    ? res.end(gzipSync(payload), { headers: { 'Content-Encoding': 'gzip' }, split: 8 })
    : res.end(payload, { split: Buffer.from(payload).indexOf(Buffer.from('记')) + 1 }));
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => {
    for (const bank of ['gzip', 'utf8']) assert.equal(await (await fetch(`/v1/default/banks/${bank}/memories/recall`, post({ query: '中文' }))).text(), payload);
  });
  await run(ctx, owner);
  await activity.flush();
  assert.deepEqual(latest(owner, RECALL_EVENT, 'recallId').map((record) => record.stages[0].references.items[0].id), ['记忆😀', '记忆😀']);
});

test('truncation, invalid JSON, absent receipts and cancelled responses remain explicitly unknown', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const partial = Promise.withResolvers();
  const fetch = await server(t, (req, res) => {
    if (req.url.includes('/cancel/')) { res.partial('{"operation_id":"not-complete'); partial.resolve(); }
    else if (req.url.includes('/large/')) res.end(JSON.stringify({ operation_id: 'unobserved', padding: 'x'.repeat(activityConfig.observation.maxResponseBytes) }));
    else if (req.url.includes('/invalid/')) res.end('bad json');
    else res.end('{}');
  });
  const ctx = lifecycle(activity);
  ctx.on('agent/turn-stopping', async () => {
    for (const bank of ['large', 'invalid', 'missing']) await (await fetch(`/v1/default/banks/${bank}/memories`, post({ operation_id: 'not-a-receipt' }))).text();
    const controller = new AbortController();
    const response = fetch('/v1/default/banks/cancel/memories', { ...post({}), signal: controller.signal }).then((res) => res.text());
    await partial.promise;
    controller.abort();
    await assert.rejects(response);
  });
  await ctx.serial('agent/turn-stopping', { agent: { session: owner }, turn: 1, step: 1 });
  await activity.flush();
  const writes = latest(owner, WRITEBACK_EVENT, 'batchId');
  assert.deepEqual(writes.map((record) => record.status), ['failed', 'failed', 'receipt_missing', 'cancelled']);
  assert.deepEqual(writes.map((record) => record.errorKind), ['body_limit', 'invalid_json', null, 'cancelled']);
  assert.ok(writes.every((record) => record.serverOperationIds.length === 0));
});

test('details run outside observation and unrelated requests do not replace the last observed target', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (_req, res) => res.end('{"results":[]}'));
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => {
    await (await fetch('/v1/default/banks/real/memories/recall', post({ query: 'goal' }))).text();
    await activity.runUnobserved(async () => (await fetch('/v1/default/banks/detail/pages/a')).text());
    await (await fetch('/v1/chat/completions', post({}))).text();
  });
  await run(ctx, owner);
  await activity.flush();
  assert.deepEqual(activity.getTarget(owner), { apiUrl: 'http://hindsight.test', bankId: 'real' });
  assert.equal(latest(owner, RECALL_EVENT, 'recallId').length, 1);
  assert.equal(operations(owner).size, 0);
  assert.equal(activity.inspect(session('unknown')).status, 'unobserved');
});

test('malformed real responses and explicit retain rejection never become successful evidence', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const payloads = [
    { results: [null] }, { results: [{ text: 17 }] }, null,
    { success: false, operation_id: 'rejected' }, { operation_id: 3 }, { operation_ids: 'invalid' },
  ];
  let index = 0;
  const fetch = await server(t, (_req, res) => res.end(JSON.stringify(payloads[index++])));
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => {
    for (let i = 0; i < 3; i++) await (await fetch('/v1/default/banks/b/memories/recall', post({}))).text();
    for (let i = 0; i < 3; i++) await (await fetch('/v1/default/banks/b/memories', post({}))).text();
  });
  await run(ctx, owner);
  await activity.flush();
  assert.ok(latest(owner, RECALL_EVENT, 'recallId').every((record) => record.status === 'failed'
    && record.stages[0].errorKind === 'response_shape_unknown' && record.stages[0].references.status === 'unavailable'));
  const writes = latest(owner, WRITEBACK_EVENT, 'batchId');
  assert.deepEqual(writes.map((record) => record.errorKind), ['retain_rejected', 'receipt_shape_unknown', 'receipt_shape_unknown']);
  assert.ok(writes.every((record) => record.status === 'failed' && record.serverOperationIds.length === 0));
  assert.equal(activity.hasBodyRequest(owner, 1, 1), true);
  assert.equal(activity.hasBodyRequest(owner, 2, 1), false);
});

test('malformed encoded bank identifiers are ignored without changing caller HTTP behavior', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (_req, res) => res.end('{"results":[]}'));
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => {
    assert.deepEqual(await (await fetch('/v1/default/banks/invalid%/memories/recall', post({}))).json(), { results: [] });
  });
  await run(ctx, owner);
  await activity.flush();
  assert.equal(records(owner, RECALL_EVENT).length, 0);
  assert.equal(activity.getTarget(owner), null);
});

test('DSH custom cancellation reasons remain cancelled within manager scope', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const started = Promise.withResolvers();
  const fetch = await server(t, () => started.resolve());
  const ctx = lifecycle(activity);
  const controller = new AbortController();
  const reason = { kind: 'user' };
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }) => {
    const request = activity.withScope(agent, turn, step, () => fetch('/v1/default/banks/b/memories/recall', { ...post({}), signal }));
    await started.promise;
    controller.abort(reason);
    await assert.rejects(request, (error) => error === reason);
  });
  await ctx.waterfall('agent/pre-step', { agent: { session: owner }, turn: 1, step: 1, signal: controller.signal }, () => {});
  await activity.flush();
  const record = latest(owner, RECALL_EVENT, 'recallId')[0];
  assert.equal(record.status, 'cancelled');
  assert.equal(record.stages[0].errorKind, 'cancelled');
});

function commit(activity, owner, id, text, source = 'plugin:hindsight', turn = 1, step = 1) {
  const event = { type: 'user/message', seq: owner.events.length, data: { id, turn, step, source: { kind: source, form: 'recall' }, content: [{ type: 'text', text }] } };
  owner.events.push(event);
  const length = owner.events.length;
  activity.observeSession(owner, event);
  assert.equal(owner.events.length, length, 'post-commit observer does not re-enter the host append mutation');
  return event;
}

test('submission proves committed body independently of response references; ambiguous candidates are not guessed', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (_req, res) => res.end('{"results":[{"id":"fact","text":"private body"}]}'));
  const ctx = lifecycle(activity);
  ctx.on('agent/pre-step', async () => (await fetch('/v1/default/banks/a/memories/recall', post({}))).json());
  await run(ctx, owner);
  commit(activity, owner, 'single', '<hindsight_memory>private body</hindsight_memory>\n<hindsight_page_refresh>directory</hindsight_page_refresh>');
  await activity.flush();
  const [first] = records(owner, SUBMISSION_EVENT);
  assert.equal(first.bodyPresent, true);
  assert.equal(first.recallId, 'message:single');
  assert.deepEqual(first.candidateRecallIds, [latest(owner, RECALL_EVENT, 'recallId')[0].recallId]);
  assert.equal(first.injectionMeasurement.bodyChars, '<hindsight_memory>private body</hindsight_memory>'.length);
  assert.equal(first.injectionMeasurement.bodyChars + first.injectionMeasurement.directoryChars, first.injectionMeasurement.totalChars);
  assert.equal(latest(owner, RECALL_EVENT, 'recallId')[0].bodyPresent, null, 'returned references are not themselves proof of adoption');
  await run(ctx, owner);
  commit(activity, owner, 'ambiguous', '<hindsight_memory>body</hindsight_memory>');
  const event = commit(activity, owner, 'modified', 'rewritten by another plugin');
  activity.observeSession(owner, event);
  commit(activity, owner, 'directory', '<hindsight_pages>guide</hindsight_pages>');
  commit(activity, owner, 'mismatched-tags', '<hindsight_pages>guide</hindsight_page_refresh>');
  await activity.flush();
  const submissions = records(owner, SUBMISSION_EVENT);
  assert.equal(submissions.length, 5);
  assert.equal(submissions[1].recallId, 'message:ambiguous');
  assert.equal(submissions[1].candidateRecallIds.length, 2);
  assert.equal(submissions[2].bodyPresent, null);
  assert.equal(submissions[2].injectionMeasurement.bodyChars, null);
  assert.equal(submissions[3].bodyPresent, false);
  assert.equal(submissions[4].bodyPresent, null);
  assert.equal(event.data.source.hindsight, undefined);
});

test('manager scope has independent ownership and its message correlates without changing official messages', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (_req, res) => res.end('{"results":[{"id":"manager-fact","text":"body"}]}'));
  await activity.withScope({ session: owner }, 2, 3, async () => (await fetch('/v1/default/banks/m/memories/recall', post({}))).json());
  commit(activity, owner, 'manager-message', '<hindsight_memory>body</hindsight_memory>', 'plugin:dsh-hindsight-manager', 2, 3);
  await activity.flush();
  const recall = latest(owner, RECALL_EVENT, 'recallId')[0];
  const submission = records(owner, SUBMISSION_EVENT)[0];
  assert.deepEqual([recall.ownerTurn, recall.step, recall.source], [2, 3, 'manager']);
  assert.equal(submission.recallId, 'message:manager-message');
  assert.deepEqual(submission.candidateRecallIds, [recall.recallId]);
});

test('queued writebacks inherit originating turn before their HTTP request starts', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (req, res) => res.end(JSON.stringify({ operation_id: JSON.parse(req.body).turn.toString() })));
  const first = Promise.withResolvers();
  const ctx = lifecycle(activity);
  let chain = first.promise;
  ctx.on('agent/turn-stopping', ({ turn }) => { chain = chain.then(async () => (await fetch('/v1/default/banks/b/memories', post({ turn }))).json()); });
  await ctx.serial('agent/turn-stopping', { agent: { session: owner }, turn: 1 });
  await ctx.serial('agent/turn-stopping', { agent: { session: owner }, turn: 2 });
  first.resolve();
  await chain;
  await activity.flush();
  assert.deepEqual(latest(owner, WRITEBACK_EVENT, 'batchId').map((record) => [record.ownerTurn, record.serverOperationIds[0]]), [[1, '1'], [2, '2']]);
});

test('startup observations bind to the first new turn and disposal removes listeners', async (t) => {
  const activity = tracker(t);
  const owner = session();
  const fetch = await server(t, (_req, res) => res.end('{}'));
  const ctx = lifecycle(activity);
  ctx.on('agent/created', async () => (await fetch('/v1/default/banks/b/pages/tree')).text());
  await ctx.serial('agent/created', { agent: { session: owner }, source: 'resume' });
  await activity.flush();
  assert.equal(operations(owner).size, 0);
  await run(ctx, owner, 2);
  assert.deepEqual([...operations(owner).values()].map((record) => [record.ownerTurn, record.operation.status]), [[2, 'completed']]);
  activity.dispose();
  const count = owner.events.length;
  await (await fetch('/v1/default/banks/b/pages/tree')).text();
  assert.equal(owner.events.length, count);
});
