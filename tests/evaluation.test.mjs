import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildTrials, groupSettings, planEvaluation, runCommand, trialNativeConfig, trialStatus } from '../scripts/evaluate-hindsight.mjs';
import { accountTaskUsage, measureSession, runDshTask, verifyObservations } from '../scripts/evaluate-hindsight-worker.mjs';

const template = JSON.parse(readFileSync(new URL('../hindsight-evaluation.config.json', import.meta.url), 'utf8'));

test('unprepared evaluation plan reports missing values without starting DSH', () => {
  const plan = planEvaluation(template);
  assert.equal(plan.ready, false);
  assert.ok(plan.missing.some((message) => message.includes('runtime.cordisConfigPath')));
  assert.ok(plan.missing.some((message) => message.includes('真实任务')));
  assert.deepEqual(plan.trials, []);
});

test('evaluation alternates groups and replaces recallOptions as a whole', () => {
  const config = { ...template, tasks: [{ id: 'history' }, { id: 'ordinary' }], repetitions: 2 };
  assert.deepEqual(buildTrials(config).map(({ taskId, groupId, repetition }) => `${taskId}/${groupId}/${repetition}`), [
    'history/current/1', 'history/automatic-body-off/1', 'ordinary/automatic-body-off/1', 'ordinary/current/1',
    'history/automatic-body-off/2', 'history/current/2', 'ordinary/current/2', 'ordinary/automatic-body-off/2',
  ]);
  const settings = groupSettings(config, { overrides: { recallOptions: { budget: 'high' } } });
  assert.deepEqual(settings.recallOptions, { budget: 'high' });
});

test('trial config preserves native DSH credentials and removes conflicting routing/layer overrides', () => {
  const base = { apiToken: 'root-test-value', paths: { '/old': { autoSeed: true } }, banks: { old: { retainSessions: true } }, mapPathToBank: true, bankIdTemplate: 'old', harnesses: { dsh: { apiToken: 'dsh-test-value', autoSeed: true, manageBankConfig: true, dynamicBankId: true } } };
  const settings = groupSettings(template, template.groups[0]);
  const trial = trialNativeConfig(base, settings);
  assert.equal(trial.apiToken, base.harnesses.dsh.apiToken);
  for (const key of ['autoSeed', 'manageBankConfig', 'retainSessions', 'dynamicBankId', 'optInOnly']) assert.equal(trial[key], false);
  for (const key of ['paths', 'banks', 'harnesses', 'mapPathToBank', 'bankIdTemplate']) assert.equal(key in trial, false);
  assert.equal(base.harnesses.dsh.autoSeed, true, 'original native snapshot remains unchanged');
});

test('evaluation checks actual request evidence without claiming private runtime inspection', () => {
  const settings = { ...groupSettings(template, template.groups[0]), apiUrl: 'http://memory.test', bankId: 'trial' };
  const record = { source: 'recall', target: { apiUrl: settings.apiUrl, bankId: settings.bankId },
    inspection: { request: { mode: 'recall', parameters: settings.recallOptions } } };
  assert.equal(verifyObservations([record], settings).status, 'observed');
  assert.throws(() => verifyObservations([{ ...record, target: { ...record.target, bankId: 'different' } }], settings), /bankId/);
  assert.throws(() => verifyObservations([], settings), /No automatic request/);
  assert.equal(verifyObservations([], { ...settings, autoInject: 'none' }).status, 'no_retrieval_observed');
  const failedReflect = { ...record, status: 'failed', ownerTurn: 1, step: 1, inspection: { request: { mode: 'reflect', parameters: {} } } };
  const subsequentRecall = { ...record, ownerTurn: 1, step: 1 };
  assert.equal(verifyObservations([failedReflect, subsequentRecall], { ...settings, autoInject: 'reflect' }).checked.length, 2);
  assert.throws(() => verifyObservations([subsequentRecall], { ...settings, autoInject: 'reflect' }), /automatic mode/);
});

test('measurement uses actual upstream and manager messages, separate submission evidence and real usage', () => {
  const events = [
    { type: 'user/message', data: { id: 'message-1', source: { kind: 'plugin:hindsight' }, content: [{ type: 'text', text: '记忆🧠' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 } } },
  ];
  const result = measureSession(events, [{ recallId: 'a', status: 'running' }, { recallId: 'a', status: 'completed' }]);
  assert.equal(result.submittedCharacters, 4); assert.equal(result.returnedBodyCharacters, null); assert.equal(result.submittedBodyCharacters, null);
  assert.deepEqual(result.recalls, [{ recallId: 'a', status: 'completed' }]);
  assert.deepEqual(result.usageTotals, { inputTokens: 7, outputTokens: 3, totalTokens: null, cacheReadTokens: 2, cacheWriteTokens: null, reasoningTokens: null });
  assert.equal(measureSession([...events, { type: 'assistant/attempt', data: {} }]).usageTotals, null);
  assert.equal(measureSession([{ type: 'assistant/message', data: { turn: 1, step: 1 } }]).usageTotals, null);
  events.push({ type: 'plugin:dsh-hindsight-manager/submission', data: { messageId: 'message-1', recallId: 'a', injectionMeasurement: { bodyChars: 3, directoryChars: 1, totalChars: 4 } } });
  assert.equal(measureSession(events).submittedBodyCharacters, 3); assert.equal(measureSession(events).submittedDirectoryCharacters, 1);
  events[0].data.content[0].text = 'changed by another plugin';
  assert.equal(measureSession(events).submittedBodyCharacters, null);
  events[0].data.source.kind = 'plugin:dsh-hindsight-manager';
  assert.equal(measureSession(events).submissions.length, 1);
  const otherSession = accountTaskUsage(result, [{ sessionId: 'main' }, { sessionId: 'child' }], 'main');
  assert.equal(otherSession.usageTotals, null); assert.equal(otherSession.mainSessionUsageTotals.inputTokens, 7); assert.equal(otherSession.additionalSessionModelRequests, 1);
  assert.equal(accountTaskUsage(result, [{ sessionId: null }], 'main').usageTotals, null);
});

test('worker checkpoints before host resolution and finalizes a startup failure', async () => {
  const snapshots = [];
  const result = await runDshTask({ runtime: { hostPackageJson: 'not-an-absolute-file' }, model: { provider: 'test', model: 'fixture' }, settings: {} },
    (snapshot) => snapshots.push(structuredClone(snapshot)));
  assert.equal(snapshots[0].phase, 'booting');
  assert.equal(snapshots[0].status, 'running');
  assert.deepEqual(snapshots[0].events, []);
  assert.deepEqual(snapshots[0].modelRequests, []);
  assert.deepEqual(snapshots[0].errors, []);
  assert.equal(result.phase, 'finished');
  assert.equal(result.status, 'failed');
  assert.ok(result.error);
  assert.deepEqual(snapshots.at(-1), result);
});

test('a successful acceptance cannot pass an unfinished or failed worker', () => {
  const success = { exitCode: 0, timedOut: false };
  const finished = { phase: 'finished', status: 'completed' };
  assert.equal(trialStatus(success, finished, success), 'passed');
  for (const phase of ['booting', 'running', 'finalizing']) {
    assert.equal(trialStatus(success, { phase, status: 'running' }, success), 'failed');
    assert.equal(trialStatus(success, { phase, status: 'completed' }, success), 'failed');
  }
  assert.equal(trialStatus(success, null, success), 'failed');
  assert.equal(trialStatus({ ...success, exitCode: 1 }, finished, success), 'failed');
  assert.equal(trialStatus(success, { phase: 'finished', status: 'failed' }, success), 'failed');
  assert.equal(trialStatus({ ...success, timedOut: true }, finished, success), 'timed_out');
  assert.equal(trialStatus(success, { phase: 'running', status: 'timed_out' }, success), 'timed_out');
  assert.equal(trialStatus(success, finished, { ...success, timedOut: true }), 'timed_out');
});

test('acceptance execution retains nonzero exits, launch failures and timeouts', async () => {
  const cwd = process.cwd();
  const failed = await runCommand(process.execPath, ['-e', 'process.stdout.write("failed check");process.exitCode=3'], { cwd, timeoutMs: 1000 });
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.stdout, 'failed check');
  assert.equal(failed.timedOut, false);
  const timed = await runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd, timeoutMs: 30 });
  assert.equal(timed.timedOut, true);
  const missing = await runCommand('/nonexistent-evaluation-command', [], { cwd, timeoutMs: 1000 });
  assert.match(missing.error, /ENOENT/);
});

test('timeout terminates the trial process group including descendants holding the output pipes', async () => {
  const started = Date.now();
  const childScript = 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});setInterval(()=>{},1000)';
  const result = await runCommand(process.execPath, ['-e', childScript], { cwd: process.cwd(), timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 2000, 'descendant pipes must not leave the timed out trial hanging');
});
