import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { hostModule, hostUrl } from './host-modules.mjs';

const RECALL = 'plugin:dsh-hindsight-manager/recall';
const ACTIVITY = 'plugin:dsh-hindsight-manager/activity';
const WRITEBACK = 'plugin:dsh-hindsight-manager/writeback';
const primitives = { DisclosureRow: 'DisclosureRow', IconSparkleRegular: 'Sparkle', TextShimmer: 'TextShimmer' };
const createElement = (type, props, ...children) => ({ type, props: props ?? {},
  children: (type === primitives.DisclosureRow ? [props.title, props.collapsedContent, ...children] : children).flat(Infinity) });
const findAll = (node, predicate) => node === null || typeof node !== 'object' ? []
  : [...(predicate(node) ? [node] : []), ...node.children.flatMap((child) => findAll(child, predicate))];
const text = (node) => node === null || node === undefined ? '' : typeof node === 'object'
  ? node.children.map(text).join(' ') : String(node);
const button = (tree, label) => findAll(tree, (node) => node.type === 'button' && text(node) === label)[0];

function loadClient({ hooks = {}, fetch, language = 'zh' } = {}) {
  const definitions = [];
  const views = new Map();
  const dictionaries = {};
  const ctx = {
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(ctx),
    locale: {
      register: (_name, values) => Object.assign(dictionaries, values),
      bind: () => (key) => dictionaries[language][key],
    },
    uiConversation: { events: { register: (definition) => definitions.push(definition) } },
    slots: { inject: (_name, fn) => fn(), register: (spec, view) => views.set(spec.key ?? spec.id, { spec, view }) },
  };
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => factory((name) => name === 'react' ? { createElement, Fragment: 'Fragment', ...hooks } : primitives).apply(ctx) } },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    fetch, AbortController, Date,
  });
  return { definition: definitions[0], views, t: ctx.locale.bind(), dictionaries };
}

function inspection(patch = {}) {
  return {
    protocolVersion: 1, status: 'ready', hooksDisabled: false,
    runtime: { upstreamVersion: '0.8.8', patchSetVersion: '2', capabilities: {
      autoInjectEveryTurns: true, runtimeInspection: true, recallSummary: true, injectionCorrelation: true,
    } },
    effective: {
      workspaceRoot: '/project', bankId: 'project-bank', apiUrl: 'http://memory.internal',
      autoInject: 'recall', autoInjectEveryTurns: 1, retainSessions: true,
      injectTimeoutMs: 7000, recallOptions: { types: ['observation'], budget: 'low', max_tokens: 2000 },
    },
    ...patch,
  };
}

function record(patch = {}) {
  return {
    protocolVersion: 1, turn: null, ownerTurn: 1, recallId: 'recall-a', inspection: inspection(),
    requestedMode: 'recall', status: 'completed', interruption: null, degraded: false, skipReason: null,
    totalDurationMs: 320, stages: [{ mode: 'recall', status: 'completed', durationMs: 320,
      httpStatus: 200, errorKind: null, result: { unit: 'memories', count: 3 } }], bodyPresent: true,
    ...patch,
  };
}
const event = (type, data) => ({ type, data });
const submission = (patch = {}) => event('user/message', { source: { kind: 'plugin:hindsight', form: 'recall',
  hindsight: { protocolVersion: 1, ownerTurn: 1, recallId: 'recall-a', bodyPresent: true, ...patch } }, content: 'private memory' });
const turnLocation = (turn) => ({ kind: 'turn', turn: { turn, data: new Map() } });

function replay(definition, events) {
  const contexts = new Map();
  for (const [seq, raw] of events.entries()) {
    const event = { ...raw, seq };
    const match = definition.match[event.type]?.(event);
    if (!match) continue;
    const turn = event.type === 'user/message' ? event.data.source.hindsight.ownerTurn : event.data.turn;
    const item = { event, location: raw.location ?? (turn === null ? { kind: 'session' } : turnLocation(turn)) };
    let context = contexts.get(match.id);
    if (context) context.state = definition.update(context, item);
    else {
      context = { id: match.id, key: `activity:${match.id}`, matches: [] };
      context.state = definition.start(context, item);
      contexts.set(match.id, context);
    }
    context.matches.push(item);
  }
  return [...contexts.values()].map((context) => definition.buildViewNode(context)).filter(Boolean);
}

function activity(events, language = 'zh') {
  const client = loadClient({ language });
  const nodes = replay(client.definition, events);
  return nodes.map((node) => ({ node, tree: client.views.get('hindsight-activity').view({
    node, t: client.t, useDisclosure: () => ({ expanded: true }),
  }) }));
}

test('host keeps Hindsight in the same response process as a native tool through live updates, folding and replay', async () => {
  const [cordis, zod, { Session, appendPluginRecord }] = await Promise.all([
    hostModule('@deepseek-ai/cordis'), hostModule('zod'), hostModule('@deepseek-ai/dsh-session'),
  ]);
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      memo: (view) => view, forwardRef: (view) => view, createContext: () => ({}),
      useCallback: (fn) => fn, useMemo: (fn) => fn(), useState: (init) => [init()], useEffect() {},
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@deepseek-ai/cordis': cordis,
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: () => ({}), notifySubscribers() {} },
    '@deepseek-ai/dsh-client-ui-slots': {},
    '@deepseek-ai/dsh-client-ui-primitives': {},
    '@tanstack/react-virtual': {},
    'react-dom': {},
    zod,
  };
  const require = (name) => modules[name];
  require.asset = (path) => path;
  function loadHostClient(name, expose = '') {
    const source = readFileSync(new URL('./client.js', hostUrl(`@deepseek-ai/dsh-client-ui-${name}`)), 'utf8');
    let exports;
    runInNewContext(source.replace('return module.exports;', `${expose} return module.exports;`), {
      window: { __ModuleLoader__: { load: ({ factory }) => { exports = factory(require); } } },
    });
    return exports;
  }
  const { ConversationNodeAssembler, ConversationEventRegistry } = loadHostClient('conversation');
  const { ChatSnapshotBuilder, ChatNodeSeat, definitions } = loadHostClient('chat', `Object.assign(exports, {
    ChatSnapshotBuilder, ChatNodeSeat,
    definitions: [messageDefinition, toolDefinition, assistantDefinition, turnProcessDefinition],
  });`);
  const registry = new ConversationEventRegistry({ effect: (fn) => fn() });
  const client = loadClient();
  for (const definition of [...definitions, client.definition]) registry.register(definition);
  const assembler = new ConversationNodeAssembler(registry, { entries: () => [{ target: 'chat', create: () => new ChatSnapshotBuilder() }] });
  const session = Session.create('chat-activity');
  let consumed = 0;
  const entries = () => session.snapshotEvents().map((event) => ({ type: 'durable', event }));
  const chat = () => {
    for (const entry of entries().slice(consumed)) assembler.append(entry);
    consumed = session.snapshotEvents().length;
    assembler.flush();
    return assembler.snapshot('chat');
  };
  const seat = (snapshot, kind, open) => {
    const key = snapshot.order.find((key) => snapshot.nodes.get(key).kind === kind);
    return ChatNodeSeat({
      nodeKey: key, useChatNode: (key) => snapshot.nodes.get(key), useChatNodeBottom: () => true,
      useChatNodeProcess: (key) => snapshot.nodes.processSource(key).getSnapshot(),
      usePresentation: (select) => select({ foldCompletedTurns: true }),
      useStore: (select) => select({ turnProcesses: [{ turn: 1, answerStep: 2, collapsed: !open }] }),
      useGroupAction: () => ({}), renderSlot: (_name, props) => props, t: (key) => key, actions: {},
    });
  };
  const kinds = (snapshot) => Array.from(snapshot.order, (key) => snapshot.nodes.get(key).kind);

  assembler.activateTarget('chat');
  session.append('turn/start', { turn: 1 });
  appendPluginRecord(session, RECALL, record({ status: 'running', stages: [], totalDurationMs: null }));
  session.append('step/start', { turn: 1, step: 1 });
  session.append('user/message', { id: 'prompt', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Question' }] }, { surfaceOp: 'append' });
  const initial = chat();
  assert.deepEqual(kinds(initial), ['user', 'turn-process', 'hindsight-activity']);
  assert.equal(seat(initial, 'hindsight-activity', true).props['data-turn-process-member'], true);
  const key = seat(initial, 'hindsight-activity', true).props['data-chat-node-key'];
  appendPluginRecord(session, RECALL, record());
  session.append('tool/call', { turn: 1, step: 1, callId: 'call', name: 'read_file', arguments: '{}' });
  const snapshot = chat();
  assert.deepEqual(kinds(snapshot), ['user', 'turn-process', 'hindsight-activity', 'tool-call']);
  assert.equal(seat(snapshot, 'tool-call', true).props['data-turn-process-member'], true);
  assert.equal(seat(snapshot, 'hindsight-activity', true).props['data-turn-process-member'], true,
    'the original recall remains part of the live response when a native tool starts');

  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  session.append('assistant/message', { turn: 1, step: 2, message: { id: 'answer', role: 'assistant',
    content: [{ type: 'text', text: 'Answer' }] }, stream: [] }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 2 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  chat();
  session.append('turn/start', { turn: 2 });
  appendPluginRecord(session, ACTIVITY, { turn: null, ownerTurn: 1, operation: { id: 'write', action: 'writeBack', status: 'submitted' } });
  const live = chat();
  assembler.replaceWindow(entries(), false);
  assembler.flush();
  for (const snapshot of [live, assembler.snapshot('chat')]) {
    assert.deepEqual(kinds(snapshot).slice(0, 5), ['user', 'turn-process', 'hindsight-activity', 'tool-call', 'assistant-step']);
    const row = seat(snapshot, 'hindsight-activity', false);
    assert.equal(row.props['data-chat-node-key'], key);
    assert.equal(row.props['data-chat-turn'], 1);
    assert.equal(row.props['data-turn-process-hidden'], true);
    assert.equal(seat(snapshot, 'hindsight-activity', true).props['data-turn-process-hidden'], undefined);
    assert.equal(snapshot.nodes.get(key).data.operations[0].action, 'writeBack');
  }
  assembler.replaceWindow(entries().slice(-2), true);
  assembler.flush();
  assert.equal(kinds(assembler.snapshot('chat')).includes('hindsight-activity'), false,
    'a write whose originating turn has not loaded does not become a floating row');
  assembler.prepend(entries().slice(0, -2), false);
  assembler.flush();
  assert.equal(assembler.snapshot('chat').nodes.get(key).data.operations[0].action, 'writeBack');
});

function runtimeHarness(language = 'zh', detail) {
  const states = [];
  const effects = [];
  const pending = [];
  const requests = [];
  let cursor = 0;
  let currentSession = 'session-a';
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = { current: initial };
      return states[index];
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const previous = effects[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      pending.push(() => {
        previous?.cleanup?.();
        effects[index] = { deps, cleanup: fn() };
      });
    },
  };
  const client = loadClient({ hooks, language, fetch: (url, options) => {
    const deferred = Promise.withResolvers();
    requests.push({ url, options, ...deferred });
    return deferred.promise;
  } });
  let slot = client.views.get('hindsight-runtime-status');
  let selector;
  if (detail) {
    const [node] = replay(client.definition, detail.events);
    const tree = client.views.get('hindsight-activity').view({ node, sessionId: currentSession, t: client.t,
      useDisclosure: () => ({ expanded: true }) });
    const control = findAll(tree, (item) => typeof item.type === 'function' && item.props.selector?.kind === detail.kind)[0];
    slot = { view: control.type };
    selector = control.props.selector;
  } else assert.equal(slot.spec.name, 'conversation.session.header.utilities');
  const render = (sessionId = currentSession, changedSelector = selector) => {
    currentSession = sessionId;
    selector = changedSelector;
    cursor = 0;
    const tree = slot.view({ sessionId, t: client.t, selector, label: 'View detail' });
    findAll(tree, (node) => node.type === 'dialog')[0].props.ref.current = dialog;
    for (const effect of pending.splice(0)) effect();
    return tree;
  };
  const respond = async (index, body, { ok = true, status = 200 } = {}) => {
    requests[index].resolve({ ok, status, json: async () => body });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const unmount = () => { for (const effect of effects) effect?.cleanup?.(); };
  return { render, requests, respond, unmount, dialog };
}

test('runtime dialog reads only when opened, switched or manually reloaded and ignores obsolete responses', async () => {
  const runtime = runtimeHarness();
  assert.equal(runtime.requests.length, 0);
  button(runtime.render(), 'Hindsight').props.onClick();
  assert.match(text(runtime.render()), /读取中/);
  assert.equal(runtime.dialog.open, true);
  assert.equal(runtime.requests.length, 1);
  assert.equal(runtime.requests[0].url, '/plugins/dsh-hindsight-manager/runtime?sessionId=session-a');
  runtime.render('session/b');
  assert.equal(runtime.requests[0].options.signal.aborted, true);
  assert.match(runtime.requests[1].url, /sessionId=session%2Fb$/);
  await runtime.respond(1, { ...inspection(), sessionId: 'session/b' });
  assert.match(text(runtime.render()), /project-bank/);
  assert.match(text(runtime.render()), /读取时间/);
  await runtime.respond(0, { ...inspection({ effective: { ...inspection().effective, bankId: 'obsolete-bank' } }), sessionId: 'session-a' });
  assert.doesNotMatch(text(runtime.render()), /obsolete-bank/);
  assert.equal(runtime.requests.length, 2);
  button(runtime.render(), '重新读取').props.onClick();
  runtime.render();
  assert.equal(runtime.requests.length, 3);
  assert.equal(runtime.requests[1].options.signal.aborted, true);
  runtime.unmount();
  assert.equal(runtime.requests[2].options.signal.aborted, true);
});

test('runtime switching hides old configuration before the new response and closing aborts the query', async () => {
  const runtime = runtimeHarness();
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, inspection());
  assert.match(text(runtime.render()), /project-bank/);
  assert.doesNotMatch(text(runtime.render('new-session')), /project-bank/);
  button(runtime.render(), '关闭').props.onClick();
  runtime.render();
  assert.equal(runtime.dialog.open, false);
  assert.equal(runtime.requests[1].options.signal.aborted, true);
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  assert.equal(runtime.requests.length, 3);
});

test('cold session inspection shows loaded runtime metadata without inventing effective configuration', async () => {
  const runtime = runtimeHarness();
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, inspection({ status: 'session_not_active', effective: null }));
  const tree = runtime.render();
  assert.match(text(tree), /当前会话未激活/);
  assert.match(text(tree), /0\.8\.8/);
  assert.match(text(tree), /运行状态查询/);
  assert.doesNotMatch(text(tree), /project-bank|http:\/\/memory.internal/);
  assert.ok(findAll(tree, (node) => node.type === 'time')[0].props.dateTime);
});

test('runtime interface absence and read errors are visible without claiming the plugin is absent', async () => {
  const runtime = runtimeHarness('en');
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, inspection({ status: 'runtime_unavailable', runtime: null, effective: null, hooksDisabled: null }));
  assert.match(text(runtime.render()), /does not provide a state interface/);
  assert.doesNotMatch(text(runtime.render()), /not installed/);
  button(runtime.render(), 'Reload').props.onClick();
  runtime.render();
  await runtime.respond(1, {}, { ok: false, status: 503 });
  const tree = runtime.render();
  assert.match(text(tree), /Failed to read runtime state: HTTP 503/);
  assert.equal(findAll(tree, (node) => node.props.role === 'alert').length, 1);
  assert.equal(button(tree, 'Reload').props.disabled, false);
});

test('hooks disabled is distinct from configured recall and write-back values', async () => {
  const runtime = runtimeHarness();
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, inspection({ hooksDisabled: true, effective: { ...inspection().effective, autoInjectEveryTurns: null } }));
  assert.match(text(runtime.render()), /已停用；配置开关仍显示实例原值/);
  assert.match(text(runtime.render()), /会话回写 开启/);
  assert.match(text(runtime.render()), /自动召回方式 检索事实/);
  assert.match(text(runtime.render()), /旧增强召回频率（原版不生效） 未知/);
});

test('recall status is separate from confirmed body submission and never exposes memory content', () => {
  const events = [event('turn/start', { turn: 1 }), event(RECALL, record()), event('turn/end', { turn: 1 })];
  let [{ tree }] = activity(events);
  assert.match(text(tree), /召回完成/);
  assert.match(text(tree), /3 条可用记忆/);
  assert.match(text(tree), /已准备，待确认提交/);
  assert.doesNotMatch(text(tree), /已进入上下文/);
  [{ tree }] = activity([...events, submission()]);
  assert.match(text(tree), /已进入上下文/);
  assert.doesNotMatch(text(tree), /待确认提交|private memory/);
});

test('partial history source alone proves submission and final summary alone does not', () => {
  let [{ node, tree }] = activity([submission()]);
  assert.equal(node.data.recalls.length, 1);
  assert.match(text(tree), /检索详情未加载/);
  assert.match(text(tree), /已进入上下文/);
  assert.doesNotMatch(text(tree), /0 条|本轮未调用/);
  [{ tree }] = activity([event(RECALL, record()), event('turn/end', { turn: 1 })]);
  assert.match(text(tree), /未看到提交记录/);
  assert.doesNotMatch(text(tree), /已进入上下文/);
  [{ node, tree }] = activity([event(RECALL, record()), submission(), submission()]);
  assert.equal(node.data.recalls.length, 1);
  assert.doesNotMatch(text(tree), /检索详情未加载/);
});

test('a source with known turn location places partial history in its owner turn even when the first record is session scoped', () => {
  const location = { kind: 'step', turn: turnLocation(7).turn, step: { turn: 7, step: 1 } };
  const [{ node }] = activity([
    event(RECALL, record({ ownerTurn: 7 })),
    { ...submission({ ownerTurn: 7 }), location },
  ]);
  assert.equal(node.location, location);
  assert.equal(node.data.turn, 7);
});

test('same turn steering retains independent recalls and late records preserve submission evidence', () => {
  const [{ node, tree }] = activity([
    event('turn/start', { turn: 1 }),
    event(RECALL, record({ status: 'running', stages: [], totalDurationMs: null, bodyPresent: null })),
    submission(),
    event(RECALL, record()),
    event(RECALL, record({ recallId: 'recall-b', status: 'empty', bodyPresent: false,
      stages: [{ mode: 'pages', status: 'empty', durationMs: 22, httpStatus: 200, errorKind: null, result: { unit: 'pages', count: 0 } }] })),
    submission({ recallId: 'recall-b', bodyPresent: false }),
    event('turn/end', { turn: 1 }),
  ]);
  assert.equal(node.data.recalls.length, 2);
  assert.match(text(tree), /3 条可用记忆/);
  assert.match(text(tree), /0 个页面/);
  assert.match(text(tree), /仅提交目录／工具说明/);
  assert.match(text(tree), /已进入上下文/);
  assert.equal(findAll(tree, (node) => node.props.className === 'hm-recall').length, 2);
});

test('degraded retrieval reports successful fallback without making prior failures disappear', () => {
  const [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record({ requestedMode: 'reflect', degraded: true,
    stages: [
      { mode: 'reflect', status: 'failed', durationMs: 100, httpStatus: 503, errorKind: 'http', result: null },
      { mode: 'pages', status: 'empty', durationMs: 20, httpStatus: 200, errorKind: null, result: { unit: 'pages', count: 0 } },
      { mode: 'recall', status: 'completed', durationMs: 200, httpStatus: 200, errorKind: null, result: { unit: 'memories', count: 3 } },
    ] })),
    event(ACTIVITY, { turn: null, ownerTurn: 1, operation: { id: 'write', action: 'writeBack', status: 'submitted' } }),
  ]);
  assert.match(text(tree), /Hindsight\s+召回已降级完成/);
  assert.match(text(tree), /推理合成 · 失败 · 100 ms\s+· HTTP 503/);
  assert.match(text(tree), /3 条可用记忆/);
  assert.match(text(tree), /回写会话 · 已提交/);
});

test('404 stays distinct from a successful empty result and reflect uses characters, not memory counts', () => {
  let [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record({ status: 'failed', bodyPresent: false,
    stages: [{ mode: 'recall', status: 'not_found', durationMs: 20, httpStatus: 404, errorKind: null, result: null }] }))]);
  assert.match(text(tree), /404，原因未确认/);
  assert.doesNotMatch(text(tree), /0 条|召回完成/);
  [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record({ requestedMode: 'reflect', stages: [
    { mode: 'reflect', status: 'completed', durationMs: 20, httpStatus: 200, errorKind: null, result: { unit: 'characters', count: 31 } },
  ] }))], 'en');
  assert.match(text(tree), /31 characters of synthesized text/);
  assert.doesNotMatch(text(tree), /usable memories/);
});

test('preparation interruption retains successful retrieval with unknown body and no submission claim', () => {
  const [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record({ bodyPresent: null,
    interruption: { phase: 'preparation', kind: 'cancelled' } }))]);
  assert.match(text(tree), /召回完成/);
  assert.match(text(tree), /320 ms/);
  assert.match(text(tree), /准备阶段已取消/);
  assert.match(text(tree), /正文组装结果未知 · 未看到提交记录/);
  assert.doesNotMatch(text(tree), /召回已取消|已进入上下文/);
});

test('skipped retrieval is not mislabeled as no activity or an actual retrieval call', () => {
  const [{ tree }] = activity([event(RECALL, record({ status: 'skipped', skipReason: 'cached_decision',
    stages: [], totalDurationMs: null, bodyPresent: false })), submission({ bodyPresent: false })]);
  assert.match(text(tree), /未执行检索/);
  assert.match(text(tree), /沿用已有召回决策/);
  assert.match(text(tree), /仅提交目录／工具说明/);
  assert.doesNotMatch(text(tree), /本轮未调用|Hindsight\s+已调用|0 ms|0 条/);
});

test('unrelated user messages and unsupported protocol versions never create recall summaries', () => {
  assert.equal(activity([event('user/message', { source: { kind: 'user' }, content: 'hello' })]).length, 0);
  assert.equal(activity([event(RECALL, record({ protocolVersion: 2 })), submission({ protocolVersion: 2 })]).length, 0);
});

const detailTarget = { workspaceRoot: '/recorded', apiUrl: 'http://memory.internal/prefix', bankId: 'recorded-bank' };
function referenceEvents() {
  return [event('turn/start', { turn: 1 }), event(RECALL, record({ target: detailTarget, stages: [
    { mode: 'recall', status: 'completed', durationMs: 10, httpStatus: 200, errorKind: null,
      result: { unit: 'memories', count: 2 }, references: { status: 'recorded', missingIds: 1,
        items: [{ kind: 'memory', id: 'memory/a', documentId: 'document-a' }] } },
  ] }))];
}
function writeback(patch = {}) {
  return { protocolVersion: 1, turn: null, ownerTurn: 1, writebackId: 'write-a', batchId: 'batch-a', target: detailTarget,
    status: 'submitted', serverOperationIds: ['op-a', 'op-b'], httpStatus: 200, errorKind: null, ...patch };
}

test('references retain real IDs, distinguish missing IDs and old events, and do not imply context submission', () => {
  let [{ tree }] = activity(referenceEvents());
  assert.match(text(tree), /2 条可用记忆/);
  assert.match(text(tree), /memory\/a/);
  assert.match(text(tree), /1 项缺少稳定 ID/);
  assert.match(text(tree), /未看到提交记录/);
  const selectors = findAll(tree, (node) => typeof node.type === 'function' && node.props.selector).map((node) => node.props.selector);
  assert.deepEqual(JSON.parse(JSON.stringify(selectors)), [
    { kind: 'memory', recordId: 'recall-a', referenceId: 'memory/a', stage: 0 },
    { kind: 'document', recordId: 'recall-a', referenceId: 'memory/a', stage: 0 },
  ]);
  assert.doesNotMatch(JSON.stringify(selectors), /recorded-bank|document-a/, 'the browser sends identities of records, not service targets');
  [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record())]);
  assert.match(text(tree), /未记录引用/);
  [{ tree }] = activity([event('turn/start', { turn: 1 }), event(RECALL, record({ requestedMode: 'reflect', stages: [
    { mode: 'reflect', status: 'completed', durationMs: 10, httpStatus: 200, errorKind: null,
      result: { unit: 'characters', count: 20 }, references: { status: 'unavailable', items: [], missingIds: 0 } },
    { mode: 'pages', status: 'empty', durationMs: 10, httpStatus: 200, errorKind: null,
      result: { unit: 'pages', count: 0 }, references: { status: 'recorded', items: [], missingIds: 0 } },
  ] }))]);
  assert.match(text(tree), /本次返回未包含结构化来源/);
  assert.match(text(tree), /已记录，本阶段没有可用引用/);
});

test('writeback batches replay in their owner turn with all server IDs and no completed claim', () => {
  const events = [event('turn/start', { turn: 1 }), event(WRITEBACK, writeback({ status: 'running', serverOperationIds: [] })),
    event('turn/end', { turn: 1 }), event('turn/start', { turn: 2 }), event(WRITEBACK, writeback()),
    event(WRITEBACK, writeback({ batchId: 'batch-b', status: 'receipt_missing', serverOperationIds: [] })),
    event(WRITEBACK, writeback({ batchId: 'batch-c', status: 'failed', serverOperationIds: [], errorKind: 'parse' }))];
  const [{ node, tree }] = activity(events);
  assert.equal(node.data.turn, 1);
  assert.equal(node.data.writebacks.length, 3);
  assert.equal(node.data.operations.length, 0);
  assert.match(text(tree), /op-a/);
  assert.match(text(tree), /op-b/);
  assert.match(text(tree), /未取得可查询任务 ID/);
  assert.match(text(tree), /提交失败/);
  assert.doesNotMatch(text(tree), /全部保存完成|该任务已完成/);
  assert.equal(findAll(tree, (item) => typeof item.type === 'function' && item.props.selector?.kind === 'operation').length, 2);
  assert.equal(activity([event(WRITEBACK, writeback())]).length, 0, 'partial history without its owner turn stays unanchored');
});

test('reference detail opens once, preserves current-content semantics and cancels late reads on switch and close', async () => {
  const detail = runtimeHarness('zh', { events: referenceEvents(), kind: 'memory' });
  let tree = detail.render();
  assert.equal(detail.requests.length, 0, 'expanding activity does not prefetch details');
  button(tree, 'View detail').props.onClick();
  tree = detail.render();
  assert.equal(detail.requests.length, 1);
  assert.match(detail.requests[0].url, /sessionId=session-a&kind=memory&recordId=recall-a&referenceId=memory%2Fa&stage=0$/);
  assert.match(text(tree), /当前内容，不是本轮历史正文快照/);
  detail.render('session-b');
  assert.equal(detail.requests[0].options.signal.aborted, true);
  await detail.respond(1, { status: 'ok', kind: 'memory', resourceId: 'memory/a', target: detailTarget,
    checkedAt: '2026-11-23T10:00:00.000Z', data: { text: 'Current fact', updated_at: '2026-11-23' } });
  assert.match(text(detail.render()), /Current fact/);
  assert.match(text(detail.render()), /recorded-bank/);
  await detail.respond(0, { status: 'ok', kind: 'memory', data: { text: 'Stale content' } });
  assert.doesNotMatch(text(detail.render()), /Stale content/);
  detail.render('session-b', { kind: 'memory', recordId: 'another-recall', referenceId: 'other-id', stage: 1 });
  assert.equal(detail.requests[1].options.signal.aborted, true);
  assert.doesNotMatch(text(detail.render()), /Current fact/);
  button(detail.render(), '关闭').props.onClick();
  detail.render();
  assert.equal(detail.requests[2].options.signal.aborted, true);
  await detail.respond(2, { status: 'ok', kind: 'memory', data: { text: 'Closed result' } });
  assert.doesNotMatch(text(detail.render()), /Closed result/);
  detail.unmount();
});

test('operation details expose unknown states and failures without changing the submitted batch', async () => {
  const detail = runtimeHarness('en', { events: [event('turn/start', { turn: 1 }), event(WRITEBACK, writeback())], kind: 'operation' });
  button(detail.render(), 'View detail').props.onClick();
  detail.render();
  assert.match(detail.requests[0].url, /kind=operation&recordId=write-a&batchId=batch-a&referenceId=op-a$/);
  await detail.respond(0, { status: 'ok', kind: 'operation', checkedAt: '2026-11-23T00:00:00Z',
    data: { operation_id: 'op-a', status: 'future_state' } });
  assert.match(text(detail.render()), /Unrecognized operation state \(future_state\)/);
  assert.doesNotMatch(text(detail.render()), /This operation completed/);
  button(detail.render(), 'Reload').props.onClick();
  detail.render();
  await detail.respond(1, { status: 'not_found', httpStatus: 404, checkedAt: '2026-11-23T00:01:00Z' }, { ok: false, status: 404 });
  assert.match(text(detail.render()), /original receipts and references are preserved/);
  assert.equal(detail.requests.length, 2, 'no polling or automatic retries');
  button(detail.render(), 'Reload').props.onClick();
  detail.render();
  await detail.respond(2, { status: 'ok', kind: 'operation', checkedAt: '2026-11-23T00:02:00Z',
    data: { operation_id: 'op-a', status: 'completed' } });
  assert.match(text(detail.render()), /This operation completed/);
  assert.match(text(detail.render()), /does not prove that all consolidation or page updates finished/);
  detail.unmount();
});

test('source documents use the original reference selector and show only the current source body', async () => {
  const detail = runtimeHarness('en', { events: referenceEvents(), kind: 'document' });
  button(detail.render(), 'View detail').props.onClick();
  detail.render();
  assert.match(detail.requests[0].url, /kind=document&recordId=recall-a&referenceId=memory%2Fa&stage=0$/);
  await detail.respond(0, { status: 'ok', kind: 'document', resourceId: 'document-a', checkedAt: '2026-11-23T00:00:00Z',
    data: { original_text: 'Current source text', updated_at: '2026-11-23' } });
  assert.match(text(detail.render()), /Current source text/);
  assert.match(text(detail.render()), /not a snapshot from this turn/);
  detail.unmount();
});


test('manager v2 submission records stay separate from responses while unknown body stays unknown', () => {
  const observed = { protocolVersion: 2, status: 'observed', target: detailTarget,
    request: { method: 'POST', path: '/memories/recall', mode: 'recall', parameters: { budget: 'low', max_tokens: 2000 } },
    observedAt: '2026-11-23T00:00:00.000Z' };
  const records = [event('turn/start', { turn: 1 }), event(RECALL, record({ protocolVersion: 2,
    inspection: observed, bodyPresent: null })), event('plugin:dsh-hindsight-manager/submission', {
    protocolVersion: 2, turn: null, ownerTurn: 1, step: 0, recallId: 'recall-a', messageId: 'message-a',
    bodyPresent: true, injectionMeasurement: { bodyChars: 42, directoryChars: 0, totalChars: 42 },
  })];
  let [{ node, tree }] = activity(records);
  assert.equal(node.data.recalls.length, 2);
  assert.match(text(tree), /最近观察到的请求/);
  assert.match(text(tree), /本次响应是否被采用尚未确认/);
  assert.match(text(tree), /记忆正文: 已进入上下文/);
  assert.doesNotMatch(text(tree), /补丁版本|逐轮召回增强/);
  records.push(event('plugin:dsh-hindsight-manager/submission', {
    protocolVersion: 2, turn: null, ownerTurn: 1, step: 0, recallId: null, messageId: 'message-unknown', bodyPresent: null,
    injectionMeasurement: { bodyChars: null, directoryChars: null, totalChars: 100 },
  }));
  [{ node, tree }] = activity(records);
  assert.equal(node.data.recalls.length, 3);
  assert.match(text(tree), /消息已提交；无法确认是否包含记忆正文/);
});

test('current manager runtime dialog shows saved and observed values separately without patch metadata', async () => {
  const runtime = runtimeHarness();
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, { protocolVersion: 2, status: 'observed', configured: { apiUrl: 'http://saved.invalid', autoInject: 'none' },
    officialPackage: { version: '0.8.8' }, autoRecall: { enabled: false }, observed: { status: 'observed',
      target: { apiUrl: 'http://actual.invalid', bankId: 'actual-bank' },
      request: { method: 'POST', path: '/memories/recall', parameters: { budget: 'high' } },
    } });
  const result = text(runtime.render());
  assert.match(result, /文件中的 DSH 默认设置/);
  assert.match(result, /http:\/\/saved.invalid/);
  assert.match(result, /http:\/\/actual.invalid/);
  assert.match(result, /安装包版本 0.8.8/);
  assert.match(result, /保存值不能证明官方插件已加载/);
  assert.doesNotMatch(result, /补丁版本|已加载上游版本/);
});

test('runtime dialog shows metadata errors alongside valid settings and observations', async () => {
  const runtime = runtimeHarness();
  button(runtime.render(), 'Hindsight').props.onClick();
  runtime.render();
  await runtime.respond(0, { protocolVersion: 2, status: 'observed', configured: { apiUrl: 'http://saved.invalid' },
    officialPackage: { status: 'unavailable', packagePath: '/removed/package', error: 'ENOENT: /removed/package/package.json' },
    observed: { status: 'observed', target: { apiUrl: 'http://actual.invalid', bankId: 'actual-bank' } } });
  const result = text(runtime.render());
  assert.match(result, /安装包元数据不可用/);
  assert.match(result, /ENOENT: \/removed\/package\/package.json/);
  assert.match(result, /http:\/\/saved.invalid/);
  assert.match(result, /http:\/\/actual.invalid/);
  assert.doesNotMatch(result, /读取运行状态失败|安装包版本/);
});


test('v2 tool receipts are memory writes and turn-stopping receipts are conversation write-back', () => {
  const base = { ...writeback(), protocolVersion: 2 };
  let [{ tree }] = activity([event('turn/start', { turn: 1 }), event(WRITEBACK, { ...base, source: 'tool' })]);
  assert.match(text(tree), /写入记忆/);
  assert.doesNotMatch(text(tree), /回写会话/);
  [{ tree }] = activity([event('turn/start', { turn: 1 }), event(WRITEBACK, { ...base, source: 'writeback' })]);
  assert.match(text(tree), /回写会话/);
});
