import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import { registerHooks } from 'node:module';
import { hostModule, hostUrl } from './host-modules.mjs';
import * as manager from '../index.js';
import managerConfig from '../manager.config.json' with { type: 'json' };

const { Context } = await hostModule('@deepseek-ai/cordis');
const { Session, appendPluginRecord } = await hostModule('@deepseek-ai/dsh-session');
const { Agent: HttpAgent } = await hostModule('undici');
async function fixture(t, config = {}, saved = { apiUrl: 'http://memory.internal/proxy/prefix', apiToken: 'detail-test-token' }) {
  const directory = await mkdtemp(join(tmpdir(), 'hindsight-runtime-inspection-'));
  const configPath = join(directory, 'coding-agent.json');
  await writeFile(configPath, JSON.stringify({ mapPathToBank: { '/original': 'original-bank', '/other': 'other-bank' }, ...saved }));
  const ctx = new Context();
  const routes = new Map();
  const plugins = [];
  ctx.provide('connection', { requestRejection() {} });
  ctx.provide('webServer', { register({ path, handler }) {
    assert.equal(routes.has(path), false);
    routes.set(path, handler);
    return () => routes.delete(path);
  } });
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('Runtime inspection must not issue HTTP requests'); };
  t.after(async () => {
    for (const plugin of plugins.reverse()) await plugin.dispose();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true });
  });
  const plugin = await ctx.plugin(manager, { configPath, ...config });
  plugins.push(plugin);
  return {
    ctx, routes, configPath,
    requests: () => requests,
    async provide(name, value) {
      const provider = await ctx.plugin({ name: `inspection-test-${name}`, apply(owner) { owner.provide(name, value); } });
      plugins.push(provider);
      return provider;
    },
    async request(sessionId, method = 'GET') {
      const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`;
      let status;
      let body;
      await routes.get('/plugins/dsh-hindsight-manager/runtime')({
        method, url: `/plugins/dsh-hindsight-manager/runtime${query}`,
      }, {
        writeHead(value) { status = value; },
        end(value) { body = JSON.parse(value); },
      });
      return { status, body };
    },
    async detail(query, method = 'GET', onRequest) {
      const req = new EventEmitter();
      Object.assign(req, { method, url: `/plugins/dsh-hindsight-manager/detail?${new URLSearchParams(query)}` });
      const res = new EventEmitter();
      let status;
      let body;
      res.writeHead = (value) => { status = value; };
      res.end = (value) => { body = JSON.parse(value); };
      const pending = routes.get('/plugins/dsh-hindsight-manager/detail')(req, res);
      onRequest?.(req, res);
      await pending;
      return { status, body };
    },
  };
}

test('runtime status separates saved defaults from unobserved official state without a patched service', async (t) => {
  const f = await fixture(t);
  const absent = await f.request('cold-session');
  assert.equal(absent.status, 200);
  assert.equal(absent.body.protocolVersion, 2);
  assert.equal(absent.body.status, 'agent_service_unavailable');
  assert.equal(absent.body.configured.apiUrl, 'http://memory.internal/proxy/prefix');
  assert.equal(absent.body.observed.status, 'unobserved');
  assert.equal(absent.body.effective, undefined);
  assert.equal(JSON.stringify(absent).includes('detail-test-token'), false);
  await f.provide('hindsightRuntime', { inspect() { assert.fail('a patched official service must never be read'); } });
  const session = Session.create('active-session');
  const agents = await f.provide('agents', {
    get: (id) => id === session.id ? { session } : undefined,
    create() { assert.fail('inspection cannot create sessions'); },
    resume() { assert.fail('inspection cannot resume sessions'); },
  });
  assert.equal((await f.request('active-session')).body.status, 'unobserved');
  assert.equal((await f.request('cold-session')).body.status, 'session_not_active');
  await writeFile(f.configPath, JSON.stringify({ autoInject: 'none', apiUrl: 'http://changed.invalid' }));
  const changed = (await f.request('active-session')).body;
  assert.equal(changed.configured.autoInject, 'none');
  assert.equal(changed.observed.status, 'unobserved', 'changed saved defaults are not evidence of a runtime reload');
  await agents.dispose();
  assert.equal((await f.request('active-session')).body.status, 'agent_service_unavailable');
  assert.equal(f.requests(), 0);
});

test('runtime queries require an explicit session and remain read-only', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request()).status, 400);
  assert.equal((await f.request('')).status, 400);
  assert.equal((await f.request('active-session', 'POST')).status, 405);
  assert.equal(f.requests(), 0);
});

const target = { workspaceRoot: '/original', apiUrl: 'http://memory.internal/proxy/prefix', bankId: 'original-bank' };
const recallEvent = 'plugin:dsh-hindsight-manager/recall';
const writebackEvent = 'plugin:dsh-hindsight-manager/writeback';
const referenceQuery = { sessionId: 'active', kind: 'memory', recordId: 'recall', referenceId: 'same-id', stage: '0' };
const operationQuery = { sessionId: 'active', kind: 'operation', recordId: 'write', batchId: 'batch-a', referenceId: 'op-a' };

function detailSession(id = 'active', serviceTarget = target) {
  const session = Session.create(id);
  session.append('turn/start', { turn: 1 });
  appendPluginRecord(session, recallEvent, {
    protocolVersion: 2, turn: null, ownerTurn: 1, recallId: 'recall', target: serviceTarget,
    stages: [{ mode: 'recall', references: { status: 'recorded', missingIds: 1, items: [
      { kind: 'memory', id: 'same-id', documentId: 'source/doc' },
    ] } }, { mode: 'pages', references: { status: 'recorded', missingIds: 0, items: [{ kind: 'page', id: 'same-id' }] } }],
  });
  for (const [batchId, serverOperationIds] of [['batch-a', ['op-a', 'op-b']], ['batch-b', ['op-c']]]) {
    appendPluginRecord(session, writebackEvent, {
      protocolVersion: 2, turn: null, ownerTurn: 1, writebackId: 'write', batchId, target: serviceTarget,
      status: 'submitted', serverOperationIds, httpStatus: 200,
    });
  }
  return session;
}

test('detail reads derive bank, endpoint, reference and operation IDs from persisted session records', async (t) => {
  const f = await fixture(t);
  const a = detailSession();
  const bTarget = { ...target, workspaceRoot: '/other', bankId: 'other-bank' };
  const b = detailSession('other', bTarget);
  const before = a.snapshotEvents().slice();
  const sessions = new Map([['active', { session: a }], ['other', { session: b }]]);
  await f.provide('agents', { get: (id) => sessions.get(id) });
  const reads = [];
  globalThis.fetch = async (url, { signal, headers }) => {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/');
    const kind = parts.at(-2);
    const id = decodeURIComponent(parts.at(-1));
    reads.push({ kind, bank: decodeURIComponent(parts.at(-3)), id, signal, headers, url });
    return Response.json({ id, text: 'fact', markdown: 'page', original_text: 'document', operation_id: id, status: 'processing' });
  };
  for (const query of [referenceQuery, { ...referenceQuery, kind: 'page', stage: '1' },
    { ...referenceQuery, kind: 'document' }, operationQuery,
    { ...operationQuery, referenceId: 'op-b' }, { ...operationQuery, batchId: 'batch-b', referenceId: 'op-c' },
    { ...referenceQuery, sessionId: 'other', bankId: 'forged-default', apiUrl: 'http://forged' }]) {
    const response = await f.detail(query);
    assert.equal(response.status, 200);
    assert.ok(Date.parse(response.body.checkedAt));
  }
  assert.deepEqual(reads.map(({ kind, bank, id }) => [kind, bank, id]), [
    ['memories', target.bankId, 'same-id'], ['pages', target.bankId, 'same-id'], ['documents', target.bankId, 'source/doc'],
    ['operations', target.bankId, 'op-a'], ['operations', target.bankId, 'op-b'], ['operations', target.bankId, 'op-c'],
    ['memories', bTarget.bankId, 'same-id'],
  ]);
  assert.ok(reads.every(({ headers, url }) => headers.Authorization === 'Bearer detail-test-token' && url.startsWith(target.apiUrl)));
  assert.equal(reads.every(({ signal }) => signal instanceof AbortSignal && !signal.aborted), true);
  assert.deepEqual(a.snapshotEvents(), before, 'details create no activity records, model messages or writes');
  assert.equal(JSON.stringify(a.snapshotEvents()).includes('detail-test-token'), false);
});

test('missing or changed historical targets remain explicit without activating sessions or guessing references', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.detail(referenceQuery)).body.status, 'agent_service_unavailable');
  const active = detailSession();
  appendPluginRecord(active, recallEvent, {
    protocolVersion: 2, turn: null, ownerTurn: 1, recallId: 'old-recall', stages: [{ mode: 'recall' }],
  });
  await f.provide('agents', {
    get: (id) => id === 'active' ? { session: active } : undefined,
    create() { assert.fail('must not create a session'); }, resume() { assert.fail('must not activate old sessions'); },
  });
  assert.equal((await f.detail({ ...referenceQuery, sessionId: 'cold' })).body.status, 'session_not_active');
  await writeFile(f.configPath, JSON.stringify({ apiUrl: 'http://different.invalid' }));
  assert.equal((await f.detail(referenceQuery)).body.status, 'connection_unavailable');
  for (const query of [{ ...referenceQuery, referenceId: 'not-recorded' }, { ...referenceQuery, kind: 'page' },
    { ...referenceQuery, stage: '4' }, { ...referenceQuery, recordId: 'old-recall' },
    { ...operationQuery, referenceId: 'op-c' }]) {
    assert.equal((await f.detail(query)).body.status, 'reference_not_found');
  }
  assert.equal((await f.detail({ ...operationQuery, recordId: 'missing' })).body.status, 'record_not_found');
  assert.equal((await f.detail({ ...referenceQuery, kind: 'document', stage: '1' })).body.status, 'source_unrecorded');
  const { target: omittedTarget, ...oldTarget } = active.snapshotEvents().find((event) => event.type === recallEvent).data;
  appendPluginRecord(active, recallEvent, { ...oldTarget, recallId: 'target-missing' });
  assert.equal((await f.detail({ ...referenceQuery, recordId: 'target-missing' })).body.status, 'target_unrecorded');
  assert.equal((await f.detail({ ...referenceQuery, stage: '-1' })).status, 400);
  assert.equal((await f.detail({ ...referenceQuery, stage: '1.1' })).status, 400);
  assert.equal((await f.detail(referenceQuery, 'POST')).status, 405);
  assert.equal((await f.detail(referenceQuery)).status, 409);
  assert.equal(f.requests(), 0);
});

test('read errors and unknown operation states preserve the original receipts', async (t) => {
  const f = await fixture(t);
  const session = detailSession();
  const before = session.snapshotEvents().slice();
  await f.provide('agents', { get: () => ({ session }) });
  let result = new Response('', { status: 404 });
  globalThis.fetch = async () => { if (result instanceof Error) throw result; return result; };
  assert.equal((await f.detail(operationQuery)).status, 404);
  result = Response.json({ operation_id: 'op-a', status: 'future_status' });
  assert.equal((await f.detail(operationQuery)).body.data.status, 'future_status');
  result = Response.json({ operation_id: 'op-a' });
  assert.equal((await f.detail(operationQuery)).body.status, 'invalid_response');
  result = new Error('service unavailable');
  const failed = await f.detail(operationQuery);
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, 'service unavailable');
  assert.deepEqual(session.snapshotEvents(), before);
});

test('closing a real HTTP detail request cancels the manager read without a late response or new records', async (t) => {
  const f = await fixture(t);
  const session = detailSession();
  const before = session.snapshotEvents().slice();
  await f.provide('agents', { get: () => ({ session }) });
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const finished = Promise.withResolvers();
  globalThis.fetch = async (_url, { signal }) => {
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => {
      cancelled.resolve();
      reject(signal.reason);
    }, { once: true }));
  };
  const server = createServer(async (req, res) => {
    await f.routes.get('/plugins/dsh-hindsight-manager/detail')(req, res);
    finished.resolve();
  });
  const dispatcher = new HttpAgent({ connect(_options, connected) {
    const [clientSocket, serverSocket] = duplexPair();
    for (const socket of [clientSocket, serverSocket]) {
      socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
    }
    clientSocket.once('close', () => serverSocket.destroy());
    serverSocket.once('close', () => clientSocket.destroy());
    server.emit('connection', serverSocket);
    queueMicrotask(() => connected(null, clientSocket));
  } });
  t.after(() => dispatcher.destroy());
  const controller = new AbortController();
  // The fixture bans global fetch. Undici plus Node's HTTP parser traverses the
  // actual request/response lifecycle over a paired byte stream without a port.
  const { fetch } = await hostModule('undici');
  const request = fetch(`http://detail.test/plugins/dsh-hindsight-manager/detail?${new URLSearchParams(referenceQuery)}`, {
    dispatcher, signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await cancelled.promise;
  await finished.promise;
  assert.deepEqual(session.snapshotEvents(), before);
});

test('detail reads use the root request timeout and leave submitted records untouched on timeout', async (t) => {
  const f = await fixture(t, { requestTimeoutMs: 5 });
  const session = detailSession();
  const before = session.snapshotEvents().slice();
  await f.provide('agents', { get: () => ({ session }) });
  globalThis.fetch = async (_url, { signal }) => {
    await new Promise((_, reject) => {
      const timer = setTimeout(() => assert.fail('the configured detail timeout should cancel the read'), 1000);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  };
  const response = await f.detail(operationQuery);
  assert.equal(response.status, 504);
  assert.equal(response.body.status, 'failed');
  assert.deepEqual(session.snapshotEvents(), before);
});


test('runtime queries keep observed request targets distinct from saved defaults across sessions', async (t) => {
  const sessionUrl = hostUrl('@deepseek-ai/dsh-session');
  const resolver = registerHooks({ resolve(name, context, next) {
    return name === '@deepseek-ai/dsh-session' ? { url: sessionUrl, shortCircuit: true } : next(name, context);
  } });
  t.after(() => resolver.deregister());
  const f = await fixture(t, {}, { apiUrl: 'http://saved.invalid', autoInject: 'none', apiToken: 'private-token' });
  const first = { session: Session.create('first') };
  const second = { session: Session.create('second') };
  for (const agent of [first, second]) agent.session.append('turn/start', { turn: 1 });
  await f.provide('agents', { get: (id) => id === 'first' ? first : second });
  await f.provide('tools', {});
  await new Promise(setImmediate);
  const tracker = f.ctx.hindsightManagerObservation;
  for (const [agent, bankId] of [[first, 'bank-a'], [second, 'bank-b']]) {
    tracker.withScope(agent, 1, 0, () => channel('undici:request:create').publish({ request: {
      method: 'POST', origin: 'http://observed.invalid', path: `/v1/default/banks/${bankId}/memories/recall`,
    } }));
  }
  const actual = (await f.request('first')).body;
  assert.equal(actual.status, 'observed');
  assert.equal(actual.configured.apiUrl, 'http://saved.invalid');
  assert.deepEqual(actual.observed.target, { apiUrl: 'http://observed.invalid', bankId: 'bank-a' });
  assert.equal((await f.request('second')).body.observed.target.bankId, 'bank-b');
  assert.equal(JSON.stringify(actual).includes('private-token'), false);
  assert.equal(f.requests(), 0);
});

test('detail connections use exact explicit bindings and never guess unknown path credentials', () => {
  const actual = { apiUrl: 'http://memory.internal', bankId: 'project' };
  const base = { apiUrl: actual.apiUrl, apiToken: 'global', bankId: 'project', paths: { '/client': { apiToken: 'path' } } };
  assert.equal(manager.resolveDetailConnection(actual, base), null);
  assert.deepEqual(manager.resolveDetailConnection({ ...actual, workspaceRoot: '/client/sub' }, base), {
    ...actual, apiToken: 'path',
  });
  const bank = { ...base, mapPathToBank: { '/client': 'logical' }, banks: { logical: { bank: 'project', apiToken: 'bank' } } };
  assert.deepEqual(manager.resolveDetailConnection({ ...actual, workspaceRoot: '/client/sub' }, bank), { ...actual, apiToken: 'bank' });
  assert.equal(manager.resolveDetailConnection({ ...actual, apiUrl: 'http://different.invalid', workspaceRoot: '/client/sub' }, bank), null);
  const explicit = { ...managerConfig, detailConnections: [{ ...actual, apiToken: 'explicit' }] };
  assert.deepEqual(manager.resolveDetailConnection(actual, bank, explicit), { ...actual, apiToken: 'explicit' });
  assert.equal(manager.resolveDetailConnection({ ...actual, bankId: 'other' }, bank, explicit), null);
  assert.deepEqual(manager.resolveDetailConnection(actual, { apiUrl: actual.apiUrl, harnesses: { dsh: { apiToken: '' } } }), {
    ...actual, apiToken: '',
  });
});

test('explicit detail connections read a recorded historical service without leaking credentials', async (t) => {
  const f = await fixture(t, { detailConnections: [{ apiUrl: target.apiUrl, bankId: target.bankId, apiToken: 'explicit-secret' }] }, {
    apiUrl: 'http://current.invalid', apiToken: 'current-secret', paths: { '/unknown': { apiToken: 'unrelated-secret' } },
  });
  const session = detailSession();
  await f.provide('agents', { get: () => ({ session }) });
  globalThis.fetch = async (url, { headers }) => {
    assert.equal(url, `${target.apiUrl}/v1/default/banks/${target.bankId}/memories/same-id`);
    assert.equal(headers.Authorization, 'Bearer explicit-secret');
    return Response.json({ id: 'same-id', text: 'current memory' });
  };
  const response = await f.detail(referenceQuery);
  assert.equal(response.status, 200);
  assert.equal(response.body.data.text, 'current memory');
  assert.doesNotMatch(JSON.stringify(response), /secret/);
  assert.doesNotMatch(JSON.stringify(session.snapshotEvents()), /secret/);
});


test('connection layer merging preserves global bank entries and applies daemon transitions per layer', () => {
  const actual = { apiUrl: 'http://127.0.0.1:12400', bankId: 'project', workspaceRoot: '/client' };
  const configured = { serverMode: 'cloud', apiUrl: 'http://global.invalid', apiToken: 'global', bankId: 'project',
    paths: { '/client': { serverMode: 'daemon', apiPort: 12400 } },
    banks: { project: { apiToken: 'bank-token' } },
    harnesses: { dsh: { banks: { unrelated: { apiToken: 'other-token' } } } },
  };
  assert.deepEqual(manager.resolveDetailConnection(actual, configured), {
    apiUrl: actual.apiUrl, bankId: actual.bankId, apiToken: 'bank-token',
  });
  configured.banks.project.serverMode = 'cloud';
  assert.equal(manager.resolveDetailConnection(actual, configured), null);
  assert.equal(manager.resolveDetailConnection({ ...actual, apiUrl: managerConfig.formDefaults.apiUrl }, configured).apiToken, 'bank-token');
  assert.equal(manager.resolveDetailConnection({ ...actual, workspaceRoot: '/possible-worktree' }, configured), null);
});


test('bank credentials follow the original mapped bank rather than reversing an unrelated alias', () => {
  const actual = { apiUrl: 'http://memory.internal', bankId: 'target', workspaceRoot: '/repo' };
  const config = { apiUrl: actual.apiUrl, apiToken: 'global', mapPathToBank: { '/repo': 'target' },
    banks: { other: { bank: 'target', apiToken: 'other-key' } } };
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'global');
  config.mapPathToBank['/repo'] = 'other';
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'other-key');
  config.paths = { '/repo': { bank: 'ignored-path-alias' } };
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'other-key', 'official ignores paths.bank when selecting the original bank');
  delete config.mapPathToBank;
  assert.equal(manager.resolveDetailConnection(actual, config), null, 'an observed alias cannot identify its original bank');
  config.dynamicBankId = false;
  config.bankId = 'other';
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'other-key');
  config.mapPathToBank = { '/another-root': 'some-bank' };
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'other-key', 'an unrelated mapping does not hide a proven static original bank');
  config.resolveWorktrees = false;
  assert.equal(manager.resolveDetailConnection(actual, config).apiToken, 'other-key');
});

test('detail response identity and content must match their native resource contract', async (t) => {
  const f = await fixture(t);
  const session = detailSession();
  await f.provide('agents', { get: () => ({ session }) });
  for (const [query, data] of [
    [referenceQuery, { id: 'different', text: 'Wrong fact' }],
    [referenceQuery, { id: 'same-id', text: { nested: 'Cannot render as a string' } }],
    [referenceQuery, null], [referenceQuery, []],
    [{ ...referenceQuery, kind: 'page', stage: '1' }, { id: 'same-id', markdown: {} }],
    [operationQuery, { operation_id: 'other', status: 'processing' }],
    [operationQuery, { operation_id: 'op-a', status: {} }],
    [{ ...referenceQuery, kind: 'document' }, { id: 'source/doc', original_text: [] }],
  ]) {
    globalThis.fetch = async () => Response.json(data);
    const result = await f.detail(query);
    assert.equal(result.status, 502);
    assert.equal(result.body.status, 'invalid_response');
  }
  globalThis.fetch = async () => Response.json({ id: 'source/doc', original_text: null });
  assert.equal((await f.detail({ ...referenceQuery, kind: 'document' })).body.status, 'ok');
});
