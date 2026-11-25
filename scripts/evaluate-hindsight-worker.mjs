import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Verify only parameters present on actual requests; private upstream cache is not observable. */
export function verifyObservations(observations, settings) {
  const checked = [];
  const failedReflectScopes = new Set();
  for (const record of observations) {
    assert.equal(record.target.apiUrl.replace(/\/$/, ''), settings.apiUrl.replace(/\/$/, ''), 'Observed apiUrl differs from trial');
    assert.equal(record.target.bankId, settings.bankId, 'Observed bankId differs from trial');
    const request = record.inspection.request;
    const automatic = record.source === 'recall' || record.source === 'manager';
    if (automatic) {
      assert.notEqual(settings.autoInject, 'none', 'Automatic retrieval occurred in the disabled trial');
      const scope = `${record.ownerTurn}:${record.step}`;
      const subsequentReflectRequest = settings.autoInject === 'reflect' && failedReflectScopes.has(scope)
        && ['pages', 'recall'].includes(request.mode);
      if (!subsequentReflectRequest) assert.equal(request.mode, settings.autoInject, 'Observed automatic mode differs from trial');
      if (request.mode === 'reflect' && record.status === 'failed') failedReflectScopes.add(scope);
      if (request.mode === 'recall') {
        for (const key of ['types', 'budget', 'max_tokens']) {
          if (Object.hasOwn(settings.recallOptions, key)) assert.deepEqual(request.parameters[key], settings.recallOptions[key], `Observed recall ${key} differs from trial`);
        }
      }
    }
    checked.push({ recallId: record.recallId, source: record.source, target: record.target, request });
  }
  if (settings.autoInject !== 'none') assert.ok(checked.some((record) => record.source === 'recall' || record.source === 'manager'), 'No automatic request observed; configured mode cannot be claimed as executed');
  return { status: checked.length ? 'observed' : 'no_retrieval_observed', checked,
    unobservable: ['upstream cached configuration', 'retainSessions', 'injectTimeoutMs', 'skip reasons'],
    note: 'Evidence describes requests that actually occurred; absence does not expose private runtime settings.' };
}

/** Session accounting uses committed messages and manager-owned observation events. */
export function measureSession(events, observations = events.filter((event) => event.type === 'plugin:dsh-hindsight-manager/recall').map((event) => event.data)) {
  const committed = new Map(events.filter((event) => event.type === 'plugin:dsh-hindsight-manager/submission').map((event) => [event.data.messageId, event.data]));
  const injected = events.filter((event) => event.type === 'user/message' && ['plugin:hindsight', 'plugin:dsh-hindsight-manager'].includes(event.data.source?.kind));
  const submissions = injected.map((event) => {
    const message = event.data;
    const observed = committed.get(message.id);
    const totalCharacters = message.content.filter((block) => block.type === 'text').reduce((sum, block) => sum + block.text.length, 0);
    return { ...observed, messageId: message.id, sourceKind: message.source.kind, totalCharacters,
      measurementMatchesSubmittedText: observed?.injectionMeasurement ? observed.injectionMeasurement.totalChars === totalCharacters : null };
  });
  const latest = new Map();
  for (const record of observations) latest.set(record.recallId, record);
  const assistant = events.filter((event) => event.type === 'assistant/message');
  const attempts = events.filter((event) => event.type === 'assistant/attempt');
  const usage = assistant.map((event) => ({ turn: event.data.turn, step: event.data.step, usage: event.data.usage ?? null }));
  const completeUsage = assistant.length > 0 && attempts.length === 0 && usage.every((step) => step.usage !== null);
  const usageTotals = completeUsage ? Object.fromEntries(['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].map((key) => [
    key, usage.every((step) => typeof step.usage[key] === 'number') ? usage.reduce((sum, step) => sum + step.usage[key], 0) : null,
  ])) : null;
  const measuredSubmissions = submissions.every((message) => message.measurementMatchesSubmittedText === true);
  const sumMeasured = (key) => measuredSubmissions && submissions.every((message) => typeof message.injectionMeasurement[key] === 'number')
    ? submissions.reduce((sum, message) => sum + message.injectionMeasurement[key], 0) : null;
  return {
    characterUnit: 'JavaScript String.length (UTF-16 code units)',
    submittedCharacters: submissions.reduce((sum, message) => sum + message.totalCharacters, 0),
    returnedBodyCharacters: null,
    preparedBodyCharacters: null,
    submittedBodyCharacters: sumMeasured('bodyChars'),
    submittedDirectoryCharacters: sumMeasured('directoryChars'),
    measurementNote: 'Total characters come from committed plugin:hindsight / plugin:dsh-hindsight-manager messages. Body/directory boundaries use manager submission evidence only when lengths match; unavailable values remain null.',
    submissions, recalls: [...latest.values()], usageByStep: usage, attemptsWithoutMessage: attempts.length, usageTotals,
    usageNote: 'DSH adapter-reported usage; inputTokens excludes separately reported cache tokens. Missing values remain null; incomplete attempts are not aggregated.',
  };
}

export function accountTaskUsage(metrics, modelRequests, sessionId) {
  const mainRequests = modelRequests.filter((request) => request.sessionId === sessionId);
  const otherRequests = modelRequests.filter((request) => request.sessionId !== sessionId);
  const completeTaskScope = otherRequests.length === 0 && mainRequests.length === metrics.usageByStep.length + metrics.attemptsWithoutMessage;
  return {
    ...metrics,
    scope: 'main-session',
    mainSessionUsageTotals: metrics.usageTotals,
    usageTotals: completeTaskScope ? metrics.usageTotals : null,
    additionalSessionModelRequests: otherRequests.length,
    taskUsageNote: completeTaskScope ? '全部捕获请求均属于主会话；完整性仍受各次真实 usage 是否返回限制。' : '存在其他会话/未归属模型请求或请求数不匹配，全任务用量不可得；主会话统计单列。',
  };
}

/** Replace the last complete snapshot; SIGKILL during a write leaves its predecessor intact. */
export function writeRuntimeSnapshot(path, result) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`);
  renameSync(temporary, path);
}

/** Boot real DSH and persist acquired evidence through the required synchronous checkpoint sink. */
export async function runDshTask(input, checkpoint) {
  const started = Date.now();
  const sessionId = randomUUID();
  let ctx;
  let agent;
  let session;
  let timer;
  let timedOut = false;
  let outcome = 'failed';
  const errors = [];
  const modelRequests = [];
  const result = { status: 'running', phase: 'booting', startedAt: new Date(started).toISOString(), model: input.model,
    savedSettings: input.settings, inspection: null, metrics: null, error: null, events: [], modelRequests, errors };
  function save() {
    result.durationMs = Date.now() - started;
    if (session) {
      result.sessionId = session.header.id;
      result.events = session.snapshotEvents();
      result.metrics = accountTaskUsage(measureSession(result.events), modelRequests, result.sessionId);
      if (result.phase !== 'finished') {
        result.metrics.usageTotals = null;
        result.metrics.taskUsageNote = '任务尚未最终结束；已观察的主会话用量单列，全任务用量不可得。';
      }
    }
    checkpoint(result);
  }
  function observeSession(observed) {
    if (observed.header.id !== sessionId) return;
    session = observed;
    // Publication already committed this event. Read only: appending here would reenter its lock.
    save();
  }
  save();
  try {
    const host = createRequire(input.runtime.hostPackageJson);
    const { boot } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-app-boot')));
    ctx = await boot('hindsight-evaluation', input.runtime.cordisConfigPath, [], (context) => {
      context.on('session/created', observeSession);
      context.on('session/event', observeSession);
      context.on('agent/error', ({ error }) => {
        errors.push(error.message);
        result.status = timedOut ? 'timed_out' : 'failed';
        save();
      });
      context.on('llm/stream', async function* (request, next) {
        modelRequests.push({ provider: request.provider, model: request.model, sessionId: request.sessionId ?? null, purpose: request.purpose ?? null });
        save();
        yield* next();
      });
    }, pathToFileURL(input.runtime.hostPackageJson).href);
    assert.ok(ctx.agentLoop, '预备 Cordis 配置未加载真实 DSH agentLoop');
    assert.ok(ctx.hindsightManagerObservation, '预备 Cordis 配置未加载 manager HTTP 观测服务');
    result.phase = 'running';
    save();
    agent = await ctx.agentLoop.create(sessionId, input.model, { cwd: input.workspace });
    result.inspection = ctx.hindsightManagerObservation.inspect(agent.session);
    save();
    timer = setTimeout(() => {
      timedOut = true;
      result.status = 'timed_out';
      save();
      agent.cancel({ kind: 'user' });
    }, input.timeoutMs);
    agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: input.task.prompt }] });
    await agent.whenIdle();
    clearTimeout(timer);
    save();
    await ctx.hindsightManagerObservation.flush();
    result.inspectionAfter = ctx.hindsightManagerObservation.inspect(agent.session);
    result.configurationEvidence = verifyObservations(measureSession(agent.session.snapshotEvents()).recalls, input.settings);
    assert.ok(modelRequests.length, '任务未经过真实 DSH llm/stream 调用');
    for (const request of modelRequests.filter((request) => request.sessionId === agent.session.header.id)) {
      assert.equal(request.provider, input.model.provider, '模型 provider 与指定实验模型不同');
      assert.equal(request.model, input.model.model, '模型名称与指定实验模型不同');
    }
    outcome = timedOut ? 'timed_out' : errors.length ? 'failed' : 'completed';
  } catch (error) {
    outcome = result.status = timedOut ? 'timed_out' : 'failed';
    result.error = error.message;
  } finally {
    clearTimeout(timer);
    result.phase = 'finalizing';
    save();
    try {
      if (agent) {
        agent.cancel({ kind: 'disposed' });
        await agent.whenIdle();
        save();
        await ctx.hindsightManagerObservation.flush();
      }
    } catch (error) {
      outcome = result.status = timedOut ? 'timed_out' : 'failed';
      result.sessionFinalizationError = error.message;
    }
    save();
    try {
      if (ctx) await ctx.fiber.dispose();
    } catch (error) {
      outcome = timedOut ? 'timed_out' : 'failed';
      result.disposeError = error.message;
    }
    result.status = timedOut ? 'timed_out' : errors.length ? 'failed' : outcome;
    result.phase = 'finished';
    save();
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const result = await runDshTask(input, (snapshot) => writeRuntimeSnapshot(input.resultPath, snapshot));
  process.exitCode = result.status === 'completed' ? 0 : 1;
}
