import { randomUUID } from 'node:crypto';

/** Manager-owned automatic retrieval. The official plugin keeps tools and retention. */
export function registerAutoRecall(ctx, { config, getOfficialSettings, resolveWorkspaceOverrides, resolveConnection, getTracker }) {
  if (!config.enabled) return;
  if (!['recall', 'pages', 'reflect'].includes(config.mode)
    || !Number.isInteger(config.everyTurns) || config.everyTurns < 1
    || !Number.isInteger(config.timeoutMs) || config.timeoutMs < 1) {
    throw new Error('manager.config.json autoRecall requires a supported mode and positive everyTurns/timeoutMs');
  }
  let sessions = new WeakMap();
  let removeHook;

  async function preStep({ agent, turn, step, signal }, next) {
    const decision = await next();
    if (decision.kind !== 'enter' || signal.aborted || agent.session.header.origin === 'subagent') return decision;
    const input = decision.messages.filter((message) => message.source?.kind === 'user');
    const query = input.flatMap((message) => message.content)
      .filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim();
    if (!query) return decision;
    const tracker = getTracker();
    if (!tracker) throw new Error('Hindsight manager observation has not loaded');
    await tracker.flush();
    const official = getOfficialSettings();
    if (official.disabled === true) return decision;
    const target = tracker.getTarget(agent.session);
    // Without an observed official target, ordinary conversations remain usable.
    if (!target) return decision;
    const cwd = agent.session.header.cwd;
    const overrides = resolveWorkspaceOverrides(official, cwd);
    if (overrides.optedIn === false) return decision;
    if (overrides.status !== 'resolved') throw new Error(`Cannot resolve official workspace configuration: ${overrides.reason}`);
    const selected = [overrides.path, overrides.bank].filter((section) => section !== undefined);
    let disabled = official.disabled;
    let autoInject = official.autoInject;
    for (const section of selected) {
      if (Object.hasOwn(section, 'disabled')) disabled = section.disabled;
      if (Object.hasOwn(section, 'autoInject')) autoInject = section.autoInject;
      else if (Object.hasOwn(section, 'autoReflect')) autoInject = section.autoReflect === false ? 'none' : 'reflect';
    }
    if (disabled === true) return decision;
    if (tracker.hasBodyRequest(agent.session, turn, step)) {
      throw new Error('Official automatic retrieval already ran in this step; restart DSH with autoInject=none before enabling manager recall');
    }
    // The manager cannot inspect the official plugin's private workspace cache.
    // Require an explicit single owner of automatic body retrieval.
    if (autoInject !== 'none') {
      throw new Error('Manager automatic recall requires official autoInject=none and a DSH restart');
    }
    let state = sessions.get(agent.session);
    if (!state) {
      state = { turns: 0, lastTurn: null, lastInput: null };
      sessions.set(agent.session, state);
    }
    const identity = input.map((message) => message.id).join(':');
    if (identity && identity === state.lastInput) return decision;
    state.lastInput = identity || null;
    if (state.lastTurn !== turn) { state.lastTurn = turn; state.turns++; }
    if ((state.turns - 1) % config.everyTurns !== 0) return decision;
    const connection = resolveConnection({ ...target, workspaceRoot: cwd });
    if (!connection) throw new Error('No saved connection matches the observed Hindsight service and bank');
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
    const base = `${connection.apiUrl.replace(/\/+$/, '')}/v1/default/banks/${encodeURIComponent(target.bankId)}`;
    const headers = { 'Content-Type': 'application/json', 'Accept-Encoding': 'identity',
      ...(connection.apiToken ? { Authorization: `Bearer ${connection.apiToken}` } : {}) };
    const text = await tracker.withScope(agent, turn, step, async () => {
      let response;
      if (config.mode === 'recall') {
        response = await fetch(`${base}/memories/recall`, { method: 'POST', headers, signal: requestSignal,
          body: JSON.stringify({ ...config.recallOptions, query }) });
      } else if (config.mode === 'pages') {
        const params = new URLSearchParams({ q: query, limit: String(config.pageSearchLimit) });
        response = await fetch(`${base}/pages/search?${params}`, { headers, signal: requestSignal });
      } else if (config.mode === 'reflect') {
        response = await fetch(`${base}/reflect`, { method: 'POST', headers, signal: requestSignal,
          body: JSON.stringify({ query, budget: config.reflectBudget }) });
      } else {
        throw new Error(`Unsupported manager recall mode: ${config.mode}`);
      }
      if (!response.ok) throw new Error(`Hindsight ${config.mode} returned HTTP ${response.status}`);
      const result = await response.json();
      if (config.mode === 'reflect') return result.text.trim();
      if (config.mode === 'pages') return result.results.map((page) => `- ${page.name} (${page.id}): ${page.snippet}`).join('\n');
      return result.results.map((fact) => fact.text.trim()).filter(Boolean).map((fact) => `- ${fact}`).join('\n');
    });
    await tracker.flush();
    signal.throwIfAborted();
    if (!text) return decision;
    return { ...decision, messages: [...decision.messages, {
      id: randomUUID(), role: 'user', source: { kind: 'plugin:dsh-hindsight-manager', form: 'recall' },
      content: [{ type: 'text', text: `<hindsight_memory>\n${text}\n</hindsight_memory>` }],
    }] };
  }

  // Both plugins prepend. Register after each agent is created so the manager
  // can inspect the official plugin's output without mounting it a second time.
  function attach() {
    removeHook?.();
    removeHook = ctx.on('agent/pre-step', preStep, { prepend: true });
  }
  attach();
  ctx.on('agent/created', attach);
  ctx.on('agent/disposed', ({ agent }) => sessions.delete(agent.session));
  ctx.effect(() => () => { removeHook?.(); sessions = new WeakMap(); });
}
