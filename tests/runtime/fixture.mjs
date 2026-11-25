import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import * as manager from '../../index.js';
import { hostModule, hostUrl } from '../host-modules.mjs';

export const memoryOrigin = 'http://memory.runtime.invalid';
export const send = (agent, text) => agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
export const eventsOf = (agent, type) => agent.session.snapshotEvents().filter((event) => event.type === type).map((event) => event.data);

// Real Undici request/response parsing and diagnostics, without opening network sockets.
export async function memoryTransport(handle) {
  const { Agent, getGlobalDispatcher, setGlobalDispatcher } = await hostModule('undici');
  const previous = getGlobalDispatcher();
  const errors = [];
  const dispatcher = new Agent({ connect(options, connected) {
    assert.equal(options.hostname, new URL(memoryOrigin).hostname);
    let raw = Buffer.alloc(0);
    let done = false;
    const socket = new Duplex({ read() {}, write(chunk, _encoding, callback) {
      raw = Buffer.concat([raw, chunk]);
      const boundary = raw.indexOf('\r\n\r\n');
      if (boundary >= 0 && !done) {
        const header = raw.subarray(0, boundary).toString();
        const length = Number(/content-length: (\d+)/i.exec(header)?.[1] ?? 0);
        if (raw.length >= boundary + 4 + length) {
          done = true;
          const [method, path] = header.split('\r\n')[0].split(' ');
          const body = length ? JSON.parse(raw.subarray(boundary + 4, boundary + 4 + length).toString()) : undefined;
          Promise.resolve().then(() => handle({ method, path: new URL(path, memoryOrigin).pathname, url: new URL(path, memoryOrigin), body }))
            .then((value) => {
              const payload = JSON.stringify(value);
              socket.push(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`);
            }, (error) => { errors.push(error); socket.destroy(error); });
        }
      }
      callback();
    } });
    socket.setNoDelay = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
    queueMicrotask(() => connected(null, socket));
  } });
  setGlobalDispatcher(dispatcher);
  return { errors, async dispose() { setGlobalDispatcher(previous); await dispatcher.destroy(); } };
}

export async function fixture(t, officialPackagePath, { withManager = true, settings = {}, managerSettings = {}, modelText = 'Done', expectedErrors = [] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-original-runtime-'));
  const officialCopy = join(directory, 'official');
  mkdirSync(join(officialCopy, 'dist'), { recursive: true });
  // Copy the unmodified bundle and manifest only. Companion skill sync has no source asset.
  for (const file of ['package.json', 'dist/dsh.js']) copyFileSync(join(officialPackagePath, file), join(officialCopy, file));
  const packageBefore = readFileSync(join(officialPackagePath, 'dist/dsh.js'));
  const manifestBefore = readFileSync(join(officialPackagePath, 'package.json'));
  const manifest = JSON.parse(manifestBefore);
  assert.equal(manifest.name, '@vectorize-io/hindsight-coding-agents');
  assert.equal(manifest.version, '0.8.8');
  const configPath = join(directory, 'coding-agent.json');
  const root = join(directory, 'workspace');
  mkdirSync(root);
  const native = { serverMode: 'self-hosted', apiUrl: memoryOrigin, bankId: 'observations',
    autoSeed: false, autoUpdate: false, codebaseSurvey: false, manageBankConfig: false,
    retainSessions: false, autoInject: 'recall', ...settings };
  writeFileSync(configPath, JSON.stringify(native));
  const previousEnvironment = new Map(Object.entries(process.env).filter(([key]) => key.startsWith('HINDSIGHT_')));
  for (const key of previousEnvironment.keys()) delete process.env[key];
  // Upstream's documented test isolation; not product configuration injection.
  Object.assign(process.env, { HINDSIGHT_CONFIG: configPath, HINDSIGHT_LOG_FILE: join(directory, 'official.log'),
    HINDSIGHT_DIAG_FILE: join(directory, 'official-diagnostics.jsonl'), HINDSIGHT_USAGE_FILE: join(directory, 'usage.jsonl') });
  const sessionUrl = hostUrl('@deepseek-ai/dsh-session');
  const resolver = registerHooks({ resolve(name, context, next) {
    return name === '@deepseek-ai/dsh-session' ? { url: sessionUrl, shortCircuit: true } : next(name, context);
  } });
  const adapter = await import(pathToFileURL(join(officialCopy, 'dist/dsh.js')));
  assert.equal(adapter.createDshRuntime, undefined, 'test requires upstream exports, not the enhanced bundle');
  const { Context } = await hostModule('@deepseek-ai/cordis');
  const { default: AgentLoop } = await hostModule('@deepseek-ai/dsh-agent-loop');
  const ctx = new Context();
  const plugins = [];
  const agents = [];
  const requests = [];
  const modelCalls = [];
  const errors = [];
  const routes = new Map();
  const responses = {
    recall: ({ body }) => ({ results: [{ id: 'fact-1', text: `Memory about ${body.query}`, type: 'world', document_id: 'doc-1' }] }),
    pages: () => ({ results: [{ id: 'page-1', name: 'Page one', snippet: 'Remember release rules' }] }),
    reflect: () => ({ text: 'Reflection about release rules' }),
    retain: () => ({ success: true, async: true, operation_ids: ['server-operation-1', 'server-operation-2'] }),
    operation: ({ path }) => ({ operation_id: decodeURIComponent(path.split('/').at(-1)), status: 'completed' }),
    memory: () => ({ id: 'fact-1', text: 'Saved fact', type: 'world', document_id: 'doc-1' }),
    page: () => ({ id: 'page-1', name: 'Page one', markdown: 'Saved page' }),
    document: () => ({ id: 'doc-1', bank_id: 'observations', original_text: 'Source content' }),
  };
  const transport = await memoryTransport((request) => {
    requests.push(request);
    const { path, method } = request;
    if (path.endsWith('/memories/recall')) return responses.recall(request);
    if (path.endsWith('/pages/search')) return responses.pages(request);
    if (path.endsWith('/reflect')) return responses.reflect(request);
    if (path.endsWith('/pages/tree')) return { roots: [] };
    if (path === '/v1/version') return { api_version: '1.2.3' };
    if (path.endsWith('/config')) return { config: { store_document_text: true } };
    if (path.endsWith('/memories') && method === 'POST') return responses.retain(request);
    if (path.includes('/operations/')) return responses.operation(request);
    if (path.includes('/memories/')) return responses.memory(request);
    if (path.includes('/pages/')) return responses.page(request);
    if (path.includes('/documents/')) return responses.document(request);
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  t.after(async () => {
    for (const agent of agents) { agent.cancel({ kind: 'disposed' }); await agent.whenIdle(); }
    for (const plugin of plugins.reverse()) await plugin.dispose();
    await transport.dispose();
    resolver.deregister();
    for (const key of Object.keys(process.env).filter((key) => key.startsWith('HINDSIGHT_'))) delete process.env[key];
    for (const [key, value] of previousEnvironment) process.env[key] = value;
    for (const agent of agents) rmSync(join(tmpdir(), 'hindsight-dsh', `${agent.session.header.id}.json`), { force: true });
    assert.deepEqual(readFileSync(join(officialPackagePath, 'dist/dsh.js')), packageBefore, 'official source stays byte-identical');
    assert.deepEqual(readFileSync(join(officialPackagePath, 'package.json')), manifestBefore, 'official manifest stays byte-identical');
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(transport.errors, []);
    assert.deepEqual(errors, expectedErrors, 'real DSH lifecycle errors');
  });
  for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native']) {
    const plugin = await hostModule(`@deepseek-ai/${name}`);
    plugins.push(await ctx.plugin(plugin.default ?? plugin));
  }
  ctx.provide('llm', { async prepareCall(config, signal) {
    signal.throwIfAborted();
    return { config, adapterDefaults: {}, async *stream(request) {
      modelCalls.push(request);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: modelText };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: modelText } };
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } };
      yield { type: 'finish', reason: 'stop' };
    } };
  } });
  plugins.push(await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }));
  ctx.provide('webServer', { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path); } });
  ctx.provide('connection', { requestRejection() {} });
  ctx.on('agent/error', ({ error }) => errors.push(error.message));
  if (withManager) plugins.push(await ctx.plugin(manager, { configPath, officialPackagePath: officialCopy, ...managerSettings }));
  plugins.push(await ctx.plugin(adapter));
  assert.equal(ctx.hindsightRuntime, undefined, 'original package exposes no private runtime inspection');
  async function request(action, { sessionId, body, query = {}, expectedStatus = 200 } = {}) {
    const route = `/plugins/dsh-hindsight-manager/${action}`;
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.url = `${route}?${new URLSearchParams({ ...(sessionId ? { sessionId } : {}), ...query })}`;
    req.method = body === undefined ? 'GET' : 'POST'; req.headers = {};
    let status; let result;
    await routes.get(route)(req, Object.assign(new EventEmitter(), { writeHead(value) { status = value; }, end(value) { result = JSON.parse(value); } }));
    assert.equal(status, expectedStatus, JSON.stringify(result));
    return result;
  }
  return { ctx, root, configPath, requests, responses, modelCalls, native, request, errors,
    async createAgent({ cwd = root } = {}) {
      const agent = await ctx.agentLoop.create(randomUUID(), { provider: 'test', model: 'test' }, { cwd });
      agents.push(agent); return agent;
    },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); await ctx.hindsightManagerObservation?.flush(); },
  };
}
