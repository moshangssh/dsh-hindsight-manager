import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, inflate, brotliDecompress } from 'node:zlib';

export const ACTIVITY_EVENT = 'plugin:dsh-hindsight-manager/activity';
export const RECALL_EVENT = 'plugin:dsh-hindsight-manager/recall';
export const WRITEBACK_EVENT = 'plugin:dsh-hindsight-manager/writeback';
export const SUBMISSION_EVENT = 'plugin:dsh-hindsight-manager/submission';
const config = JSON.parse(readFileSync(new URL('./activity.config.json', import.meta.url), 'utf8'));
const requestPathPattern = new RegExp(config.requestPathPattern);
const requestRules = config.requests.map((rule) => ({ ...rule, pattern: new RegExp(rule.path) }));
const decompressors = { gzip: promisify(gunzip), deflate: promisify(inflate), br: promisify(brotliDecompress) };
const unavailableReferences = () => ({ status: 'unavailable', items: [], missingIds: 0 });
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectList = (value) => Array.isArray(value) && value.every(object);

function references(kind, values) {
  const items = [];
  let missingIds = 0;
  for (const value of values) {
    if (typeof value.id !== 'string' || !value.id.trim()) { missingIds++; continue; }
    items.push({ kind, id: value.id,
      ...(typeof value.document_id === 'string' && { documentId: value.document_id }),
      ...(typeof value.chunk_id === 'string' && { chunkId: value.chunk_id }),
      ...(typeof value.type === 'string' && { type: value.type }),
      ...(typeof value.updated_at === 'string' && { updatedAt: value.updated_at }),
    });
  }
  return { status: 'recorded', items, missingIds };
}

function capture() { return { chunks: [], length: 0, error: null }; }
function addChunk(body, chunk, limit) {
  body.length += chunk.byteLength;
  if (body.error) return;
  if (body.length > limit) { body.chunks = []; body.error = 'body_limit'; return; }
  body.chunks.push(Buffer.from(chunk));
}
async function jsonBody(body, encoding) {
  if (body.error) return { error: body.error };
  if (!body.length) return { error: 'body_unobserved' };
  let bytes = Buffer.concat(body.chunks);
  if (encoding && encoding !== 'identity') {
    if (!config.observation.encodings.includes(encoding)) return { error: 'encoding_unsupported' };
    try { bytes = await decompressors[encoding](bytes, { maxOutputLength: config.observation.maxDecodedBytes }); }
    catch { return { error: 'decode_failed' }; }
  }
  if (bytes.length > config.observation.maxDecodedBytes) return { error: 'body_limit' };
  try { return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), error: null }; }
  catch { return { error: 'invalid_json' }; }
}

function responseSummary(mode, data, resource) {
  const unknown = { result: null, references: unavailableReferences(), error: 'response_shape_unknown' };
  if (!object(data)) return unknown;
  if (mode === 'recall' && objectList(data.results) && data.results.every((item) => item.text == null || typeof item.text === 'string')) {
    const values = data.results.filter((item) => typeof item.text === 'string' && item.text.trim());
    return { result: { unit: 'memories', count: values.length }, references: references('memory', values) };
  }
  if (mode === 'pages' && objectList(data.results)) {
    return { result: { unit: 'pages', count: data.results.length }, references: references('page', data.results) };
  }
  if (mode === 'pages' && resource.startsWith('/pages/') && resource !== '/pages/search' && (typeof data.body === 'string' || typeof data.markdown === 'string')) {
    let id = data.id;
    if (id == null) {
      try { id = decodeURIComponent(resource.slice('/pages/'.length)); }
      catch { return unknown; }
    }
    return { result: { unit: 'pages', count: 1 }, references: references('page', [{ ...data, id }]) };
  }
  if (mode === 'reflect' && typeof data.text === 'string') {
    return { result: { unit: 'characters', count: data.text.trim().length },
      references: objectList(data.based_on?.memories) ? references('memory', data.based_on.memories) : unavailableReferences() };
  }
  return unknown;
}

function measurement(content) {
  const text = typeof content === 'string' ? content : content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  const bodies = [...text.matchAll(/<hindsight_memory>[\s\S]*?<\/hindsight_memory>/g)];
  const directories = [...text.matchAll(/<hindsight_(pages|page_refresh)>[\s\S]*?<\/hindsight_\1>/g)];
  let rest = text.replace(/<hindsight_memory>[\s\S]*?<\/hindsight_memory>/g, '');
  rest = rest.replace(/<hindsight_(pages|page_refresh)>[\s\S]*?<\/hindsight_\1>/g, '').trim();
  const known = !rest && bodies.length + directories.length > 0;
  const bodyChars = known ? bodies.reduce((sum, match) => sum + match[0].length, 0) : null;
  return { bodyPresent: known ? bodies.length > 0 : null, injectionMeasurement: {
    bodyChars,
    directoryChars: known ? text.length - bodyChars : null,
    totalChars: text.length,
  } };
}

// Public Cordis dispatch establishes the async owner before the official
// plugin starts work. Each HTTP request freezes that owner, including queues.
export function createActivityTracker(appendRecord) {
  const context = new AsyncLocalStorage();
  let sessions = new WeakMap();
  const requests = new Map();
  const subscriptions = [];
  const pending = new Set();
  let disposed = false;

  function sessionState(session) {
    let state = sessions.get(session);
    if (!state) {
      state = { observed: new Set(), inspections: null, latestRequestId: null, candidates: [], committed: new Set(),
        startup: { session, turn: null, step: null, source: 'startup', pending: [] } };
      sessions.set(session, state);
    }
    return state;
  }
  function emit(scope, type, data) {
    if (!sessions.has(scope.session)) return;
    if (scope.turn === null) { scope.pending.push([type, data]); return; }
    appendRecord(scope.session, type, { ...data, turn: null, ownerTurn: scope.turn, step: scope.step });
  }
  function publish(scope, operation) { emit(scope, ACTIVITY_EVENT, { operation }); }
  function enter(session, turn, step, source, signal) {
    const state = sessionState(session);
    if (!state.observed.has(turn)) {
      state.observed.add(turn);
      appendRecord(session, ACTIVITY_EVENT, { turn: null, ownerTurn: turn, operation: null });
    }
    if (state.startup.turn === null) {
      state.startup.turn = turn;
      for (const [type, data] of state.startup.pending) emit(state.startup, type, data);
      state.startup.pending.length = 0;
    }
    return { session, turn, step: step ?? null, source, signal };
  }
  function start(scope, action, success) {
    const operation = { id: randomUUID(), action, status: 'running' };
    publish(scope, operation);
    return { success, finish(status) { publish(scope, { ...operation, status }); } };
  }
  function queue(fn) {
    const work = Promise.resolve().then(() => disposed ? undefined : fn());
    pending.add(work);
    work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  }
  function listen(name, handler) { subscribe(name, handler); subscriptions.push([name, handler]); }
  function inspection(item, parameters, requestStatus) {
    return { protocolVersion: 2, status: 'observed', target: item.target, ownerTurn: item.scope.turn, step: item.scope.step,
      observedAt: item.observedAt, request: { method: item.method, path: item.resource, mode: item.mode,
        parameters, observationStatus: requestStatus }, source: item.scope.source };
  }
  function recallRecord(item, status, stages, observed) {
    return { protocolVersion: 2, recallId: item.id, target: item.target, source: item.scope.source,
      inspection: observed, requestedMode: item.mode, status, stages, bodyPresent: null,
      skipReason: null, interruption: null, degraded: false,
      totalDurationMs: status === 'running' ? null : performance.now() - item.started };
  }
  function writebackRecord(item, status, ids, errorKind) {
    return { protocolVersion: 2, writebackId: item.id, batchId: item.id, target: item.target,
      source: item.scope.source, status, serverOperationIds: ids, httpStatus: item.httpStatus, errorKind };
  }

  listen('undici:request:create', ({ request }) => {
    const scope = context.getStore();
    if (!scope || disposed || !sessions.has(scope.session)) return;
    const url = new URL(request.path, request.origin);
    if (!requestPathPattern.test(url.pathname)) return;
    const match = /^(.*)\/v1\/[^/]+\/banks\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!match) return;
    const resource = match[3] ?? '';
    let bankId;
    // A malformed URL segment has no usable bank identity. Observation must
    // not turn that request into an uncaught diagnostics subscriber exception.
    try { bankId = decodeURIComponent(match[2]); }
    catch { return; }
    const target = { apiUrl: `${url.origin}${match[1]}`, bankId,
      ...(scope.session.header?.cwd && { workspaceRoot: scope.session.header.cwd }) };
    const mode = request.method === 'POST' && resource === '/memories/recall' ? 'recall'
      : request.method === 'POST' && resource === '/reflect' ? 'reflect'
        : resource === '/pages/search' || (request.method === 'GET' && /^\/pages\/[^/]+$/.test(resource) && resource !== '/pages/tree') ? 'pages' : null;
    const writeback = request.method === 'POST' && resource === '/memories';
    const rule = requestRules.find((rule) => (rule.method === '*' || rule.method === request.method) && rule.pattern.test(url.pathname));
    const action = scope.source === 'writeback' && writeback ? 'writeBack' : rule.action;
    const item = { id: randomUUID(), scope, target, resource, mode, writeback, method: request.method,
      observedAt: new Date().toISOString(), started: performance.now(), httpStatus: null, encoding: null,
      requestBody: capture(), responseBody: capture(), query: url.searchParams,
      activity: scope.source === 'tool' || mode || writeback ? null : start(scope, action, rule.success) };
    requests.set(request, item);
    const observed = inspection(item, {}, 'pending');
    sessionState(scope.session).inspections = observed;
    sessionState(scope.session).latestRequestId = item.id;
    if (mode) {
      sessionState(scope.session).candidates.push({ id: item.id, turn: scope.turn, step: scope.step, source: scope.source, success: false });
      emit(scope, RECALL_EVENT, recallRecord(item, 'running', [], observed));
    }
    if (writeback) emit(scope, WRITEBACK_EVENT, writebackRecord(item, 'running', [], null));
  });
  listen('undici:request:bodyChunkSent', ({ request, chunk }) => {
    const item = requests.get(request);
    if (item) addChunk(item.requestBody, chunk, config.observation.maxRequestBytes);
  });
  listen('undici:request:headers', ({ request, response }) => {
    const item = requests.get(request);
    if (!item) return;
    item.httpStatus = response.statusCode;
    for (let i = 0; i < response.headers.length; i += 2) {
      if (String(response.headers[i]).toLowerCase() === 'content-encoding') item.encoding = String(response.headers[i + 1]).toLowerCase();
    }
  });
  listen('undici:request:bodyChunkReceived', ({ request, chunk }) => {
    const item = requests.get(request);
    if (item) addChunk(item.responseBody, chunk, config.observation.maxResponseBytes);
  });
  async function complete(item, error) {
    const requestData = item.method === 'GET' ? { value: {}, error: null } : await jsonBody(item.requestBody, 'identity');
    const parameters = {};
    for (const key of config.observation.requestParameters) {
      if (requestData.value && Object.hasOwn(requestData.value, key)) parameters[key] = requestData.value[key];
      else if (item.query.has(key)) parameters[key] = item.query.get(key);
    }
    const observed = inspection(item, parameters, requestData.error ?? 'recorded');
    const state = sessions.get(item.scope.session);
    if (state?.latestRequestId === item.id) state.inspections = observed;
    const ok = !error && item.httpStatus >= 200 && item.httpStatus < 300;
    const cancelled = error && (error.name === 'AbortError' || error.code === 'UND_ERR_ABORTED'
      || item.scope.signal?.aborted && error === item.scope.signal.reason);
    const parsed = ok ? await jsonBody(item.responseBody, item.encoding) : { error: error ? (cancelled ? 'cancelled' : 'transport_error') : 'http_error' };
    const failed = cancelled ? 'cancelled' : 'failed';
    item.activity?.finish(ok ? item.activity.success : 'failed');
    if (item.mode) {
      const summary = parsed.error ? { result: null, references: unavailableReferences() } : responseSummary(item.mode, parsed.value, item.resource);
      const observationError = parsed.error ?? summary.error ?? null;
      const status = ok && !observationError ? (summary.result.count === 0 ? 'empty' : 'completed') : failed;
      const candidate = state?.candidates.find((candidate) => candidate.id === item.id);
      if (candidate) candidate.success = ok && summary.result?.count > 0;
      emit(item.scope, RECALL_EVENT, recallRecord(item, status, [{ mode: item.mode, status,
        durationMs: performance.now() - item.started, httpStatus: item.httpStatus,
        errorKind: observationError, result: summary.result, references: summary.references }], observed));
    }
    if (item.writeback) {
      const value = parsed.value;
      const invalidReceipt = !parsed.error && (!object(value)
        || (value.success != null && typeof value.success !== 'boolean')
        || (value.operation_id != null && (typeof value.operation_id !== 'string' || !value.operation_id.trim()))
        || (value.operation_ids != null && (!Array.isArray(value.operation_ids) || value.operation_ids.some((id) => typeof id !== 'string' || !id.trim()))));
      const errorKind = parsed.error ?? (invalidReceipt ? 'receipt_shape_unknown' : value.success === false ? 'retain_rejected' : null);
      const ids = errorKind ? [] : [...new Set([value.operation_id, ...(Array.isArray(value.operation_ids) ? value.operation_ids : [])]
        .filter((id) => typeof id === 'string' && id.trim()))];
      emit(item.scope, WRITEBACK_EVENT, writebackRecord(item, ok && !errorKind ? (ids.length ? 'submitted' : 'receipt_missing') : failed, ids, errorKind));
    }
    item.requestBody.chunks = [];
    item.responseBody.chunks = [];
  }
  function finish(request, error) {
    const item = requests.get(request);
    if (!item) return;
    requests.delete(request);
    queue(() => complete(item, error));
  }
  listen('undici:request:trailers', ({ request }) => finish(request));
  listen('undici:request:error', ({ request, error }) => finish(request, error));
  listen('child_process', ({ process: child }) => {
    const scope = context.getStore();
    if (!scope || scope.source === 'tool') return;
    const report = (status) => {
      const script = child.spawnargs.find((arg) => Object.hasOwn(config.backgroundScripts, basename(arg)));
      if (script) start(scope, config.backgroundScripts[basename(script)], 'submitted').finish(status);
    };
    const spawned = () => { child.removeListener('error', failed); report('submitted'); };
    const failed = () => { child.removeListener('spawn', spawned); report('failed'); };
    child.once('spawn', spawned);
    child.once('error', failed);
  });

  const tracker = {
    observeDispatch(_mode, event, args) {
      const payload = args[0];
      if (event === 'agent/created') context.enterWith(sessionState(payload.agent.session).startup);
      if (event === 'agent/pre-step' || event === 'agent/turn-stopping') {
        context.enterWith(enter(payload.agent.session, payload.turn, payload.step, event === 'agent/pre-step' ? 'recall' : 'writeback', payload.signal));
      }
      if (event === 'agent/disposed') sessions.delete(payload.agent.session);
    },
    observeSession(session, event) {
      if (event.type !== 'user/message' || !['plugin:hindsight', 'plugin:dsh-hindsight-manager'].includes(event.data.source?.kind)) return;
      const state = sessionState(session);
      if (state.committed.has(event.data.id)) return;
      state.committed.add(event.data.id);
      const prior = session.snapshotEvents().filter((item) => item.seq <= event.seq);
      const turn = event.data.turn ?? prior.findLast((item) => item.type === 'turn/start')?.data.turn;
      const step = event.data.step ?? prior.findLast((item) => item.type === 'step/start' && item.data.turn === turn)?.data.step ?? null;
      const source = event.data.source.kind === 'plugin:hindsight' ? 'recall' : 'manager';
      const values = measurement(event.data.content);
      const completing = [...pending];
      // session/event runs while append holds its mutation lock. Append our
      // ignorable record after the callback, never re-enter that mutation.
      queue(async () => {
        await Promise.all(completing);
        const candidates = state.candidates.filter((item) => item.turn === turn && item.step === step && item.source === source && item.success);
        const candidateRecallIds = candidates.map((item) => item.id);
        // Same-step responses are candidates, not proof that their particular
        // facts survived later plugins' edits to the committed message.
        const recallId = `message:${event.data.id}`;
        emit({ session, turn, step }, SUBMISSION_EVENT, { protocolVersion: 2, recallId, messageId: event.data.id,
          candidateRecallIds, source, ...values });
      });
    },
    async tool(session, name, execute) {
      const events = session.snapshotEvents();
      const turn = events.findLast((event) => event.type === 'turn/start').data.turn;
      const step = events.findLast((event) => event.type === 'step/start' && event.data.turn === turn)?.data.step ?? null;
      const scope = enter(session, turn, step, 'tool');
      const rule = config.tools[name];
      const operation = start(scope, rule ? rule.action : name, rule ? rule.success : 'completed');
      try {
        const result = await context.run(scope, execute);
        operation.finish(result?.isError ? 'failed' : operation.success);
        return result;
      } catch (error) { operation.finish('failed'); throw error; }
    },
    inspect(session) { return sessions.get(session)?.inspections ?? { protocolVersion: 2, status: 'unobserved', target: null, request: null }; },
    getTarget(session) { return sessions.get(session)?.inspections?.target ?? null; },
    hasBodyRequest(session, turn, step) {
      return sessions.get(session)?.candidates.some((item) => item.turn === turn && item.step === step && item.source === 'recall') ?? false;
    },
    runUnobserved(fn) { return context.run(undefined, fn); },
    withScope(agent, turn, step, fn) {
      const owner = context.getStore();
      const signal = owner?.session === agent.session && owner.turn === turn && owner.step === step ? owner.signal : undefined;
      return context.run(enter(agent.session, turn, step, 'manager', signal), fn);
    },
    async flush() { while (pending.size) await Promise.all([...pending]); },
    dispose() {
      disposed = true;
      for (const [name, handler] of subscriptions) unsubscribe(name, handler);
      requests.clear();
      sessions = new WeakMap();
      context.disable();
    },
  };
  return tracker;
}

export function registerActivity(ctx, { onReady = () => {} } = {}) {
  return ctx.inject(['agents', 'tools'], async (owner) => {
    const { appendPluginRecord } = await import('@deepseek-ai/dsh-session');
    const activity = createActivityTracker(appendPluginRecord);
    owner.provide('hindsightManagerObservation', activity);
    owner.effect(() => { onReady(activity); return () => { activity.dispose(); onReady(null); }; }, 'hindsight-manager: activity');
    owner.on('internal/dispatch', activity.observeDispatch);
    owner.on('session/event', activity.observeSession);
    owner.on('tools/execute', (exec, next) => exec.name.startsWith('hindsight_')
      ? activity.tool(exec.agent.session, exec.name, next) : next());
  });
}
